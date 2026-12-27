import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyMutationToArticle,
  createOfflineId,
  hasSyntheticOfflineFallback,
  matchesOfflineVisibility,
  mutationDedupeKey,
  shouldIgnoreStaleOfflineFallback,
  supersedesMutationType,
} from './state';

describe('offline article visibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('generates prefixed UUIDs when crypto.randomUUID is available and falls back to timestamp-random IDs otherwise', () => {
    expect(createOfflineId('offline-mutation')).toMatch(
      /^offline-mutation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(
        globalThis.crypto,
      ),
    });
    const lanFirst = createOfflineId('offline-mutation');
    const lanSecond = createOfflineId('offline-idempotency');
    expect(lanFirst).toMatch(/^offline-mutation-\d+-[a-z0-9]+$/);
    expect(lanSecond).toMatch(/^offline-idempotency-\d+-[a-z0-9]+$/);
    expect(lanFirst.slice('offline-mutation-'.length)).not.toBe(
      lanSecond.slice('offline-idempotency-'.length),
    );

    vi.stubGlobal('crypto', undefined);
    expect(createOfflineId('offline-mutation')).toMatch(
      /^offline-mutation-\d+-[a-z0-9]+$/,
    );
  });

  it('ignores same-view synthetic fallback payloads when a live snapshot or recovered shelf is active', () => {
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: true,
        recoveredCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: false,
        recoveredCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: true,
        hasLiveSnapshot: true,
        recoveredCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: false,
        recoveredCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: false,
        viewChanged: false,
        hasLiveSnapshot: true,
        recoveredCount: 3,
      }),
    ).toBe(false);
    expect(shouldIgnoreStaleOfflineFallback(true, true)).toBe(true);
    expect(shouldIgnoreStaleOfflineFallback(true, false)).toBe(false);
    expect(shouldIgnoreStaleOfflineFallback(false, true)).toBe(false);
  });

  it('supersedes conflicting cross-group reaction, open, and visibility mutations symmetrically', () => {
    expect(supersedesMutationType('thumbs_down', 'thumbs_up')).toBe(true);
    expect(supersedesMutationType('thumbs_down', 'boost')).toBe(true);
    expect(supersedesMutationType('thumbs_up', 'thumbs_down')).toBe(true);
    expect(supersedesMutationType('boost', 'hide')).toBe(true);
    expect(supersedesMutationType('boost', 'unhide')).toBe(true);
    expect(supersedesMutationType('boost', 'thumbs_down')).toBe(true);
    expect(supersedesMutationType('boost', 'restore')).toBe(true);
    expect(supersedesMutationType('save', 'hide')).toBe(false);
    expect(supersedesMutationType('read', 'thumbs_up')).toBe(false);

    for (const postOpen of [
      'unread',
      'read',
      'hide',
      'unhide',
      'restore',
      'thumbs_down',
    ] as const) {
      expect(supersedesMutationType(postOpen, 'open')).toBe(true);
    }
    for (const nonOverlappingOpen of [
      'save',
      'unsave',
      'thumbs_up',
      'unthumbs_up',
      'boost',
    ] as const) {
      expect(supersedesMutationType(nonOverlappingOpen, 'open')).toBe(false);
    }

    for (const postBoost of [
      'hide',
      'unhide',
      'restore',
      'thumbs_down',
    ] as const) {
      expect(supersedesMutationType(postBoost, 'boost')).toBe(true);
    }
    for (const nonOverlappingBoost of [
      'read',
      'unread',
      'save',
      'unsave',
      'open',
    ] as const) {
      expect(supersedesMutationType(nonOverlappingBoost, 'boost')).toBe(false);
    }
  });

  it('distinguishes synthetic fallback payloads from real server responses', () => {
    expect(hasSyntheticOfflineFallback({ offlineFallback: true })).toBe(true);
    expect(hasSyntheticOfflineFallback({ sessionId: 'offline' })).toBe(true);
    expect(
      hasSyntheticOfflineFallback(
        { articles: [], snapshotAt: 0 },
        { sessionId: 'real-session' },
      ),
    ).toBe(true);
    expect(
      hasSyntheticOfflineFallback(
        { articles: [], snapshotAt: 1_700_000_000_000 },
        { sessionId: 'real-session', totalFeeds: 3 },
      ),
    ).toBe(false);
    expect(hasSyntheticOfflineFallback(null, undefined)).toBe(false);
  });

  it('hides rejected and hidden articles from ordinary views', () => {
    expect(
      matchesOfflineVisibility({ hidden: false, thumbs_down: false }),
    ).toBe(true);
    expect(matchesOfflineVisibility({ hidden: true, thumbs_down: false })).toBe(
      false,
    );
    expect(matchesOfflineVisibility({ hidden: false, thumbs_down: true })).toBe(
      false,
    );
  });

  it('keeps explicit hidden and rejected views available', () => {
    expect(
      matchesOfflineVisibility({ hidden: true, thumbs_down: false }, 'hidden'),
    ).toBe(true);
    expect(
      matchesOfflineVisibility({ hidden: true, thumbs_down: true }, 'rejected'),
    ).toBe(true);
  });

  it('filters cached articles by category option case-insensitively while excluding paused and cleared unsaved items', () => {
    const engineeringArticle = {
      hidden: false,
      thumbs_down: false,
      feed_enabled: true,
      feed_category: 'Engineering',
      saved: false,
    };
    expect(
      matchesOfflineVisibility(engineeringArticle, { category: 'Engineering' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(engineeringArticle, { category: 'engineering' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(engineeringArticle, { category: 'Tech' }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { hidden: false, thumbs_down: false, feed_category: null },
        { category: 'Engineering' },
      ),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { hidden: false, thumbs_down: false },
        { category: 'Engineering' },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, feed_enabled: false },
        { category: 'Engineering' },
      ),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, cleared_at: 1000, saved: false },
        { category: 'Engineering' },
      ),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, cleared_at: 1000, saved: true },
        { category: 'Engineering' },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, hidden: true },
        { filter: 'hidden', category: 'Engineering' },
      ),
    ).toBe(true);
  });

  it('excludes actively snoozed feeds from unscoped views while keeping expired snoozes, scoped views, and history/hidden/rejected visible', () => {
    const now = 1_700_000_000_000;
    const activeSnoozed = {
      feed_id: 'feed-snoozed',
      feed_enabled: true,
      feed_category: 'Engineering',
      feed_snoozed_until: now + 60_000,
      hidden: false,
      thumbs_down: false,
      read: false,
      saved: false,
    };
    const expiredSnoozed = {
      ...activeSnoozed,
      feed_snoozed_until: now - 1,
    };
    const boundarySnoozed = {
      ...activeSnoozed,
      feed_snoozed_until: now,
    };
    const legacyArticle = {
      feed_id: 'feed-legacy',
      feed_enabled: true,
      feed_category: 'Engineering',
      hidden: false,
      thumbs_down: false,
      read: false,
      saved: false,
    };

    // Unscoped views exclude active snooze, include expired/boundary/legacy
    expect(matchesOfflineVisibility(activeSnoozed, { now })).toBe(false);
    expect(
      matchesOfflineVisibility(activeSnoozed, { filter: 'searchable', now }),
    ).toBe(false);
    expect(matchesOfflineVisibility(expiredSnoozed, { now })).toBe(true);
    expect(matchesOfflineVisibility(boundarySnoozed, { now })).toBe(true);
    expect(matchesOfflineVisibility(legacyArticle, { now })).toBe(true);

    // Feed-scoped and category-scoped views remain visible while snoozed
    expect(
      matchesOfflineVisibility(activeSnoozed, {
        feedId: 'feed-snoozed',
        now,
      }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(activeSnoozed, {
        category: 'Engineering',
        now,
      }),
    ).toBe(true);

    // Hidden, rejected, and history views remain visible while snoozed
    expect(
      matchesOfflineVisibility(
        { ...activeSnoozed, hidden: true },
        { filter: 'hidden', now },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...activeSnoozed, thumbs_down: true },
        { filter: 'rejected', now },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...activeSnoozed, read: true },
        { filter: 'history', now },
      ),
    ).toBe(true);
  });

  it('excludes articles with active per-article snoozed_until from visible streams while keeping expired, searchable, history, hidden, and rejected accessible', () => {
    const now = 1_750_000_000_000;
    const activeArticleSnoozed = {
      feed_id: 'feed-1',
      feed_enabled: true,
      feed_category: 'Engineering',
      hidden: false,
      thumbs_down: false,
      read: false,
      saved: false,
      snoozed_until: now + 60_000,
    };
    const expiredArticleSnoozed = {
      ...activeArticleSnoozed,
      snoozed_until: now - 1,
    };
    const boundaryArticleSnoozed = {
      ...activeArticleSnoozed,
      snoozed_until: now,
    };

    expect(matchesOfflineVisibility(activeArticleSnoozed, { now })).toBe(false);
    expect(
      matchesOfflineVisibility(activeArticleSnoozed, {
        feedId: 'feed-1',
        now,
      }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(activeArticleSnoozed, {
        category: 'Engineering',
        now,
      }),
    ).toBe(false);
    expect(matchesOfflineVisibility(expiredArticleSnoozed, { now })).toBe(true);
    expect(matchesOfflineVisibility(boundaryArticleSnoozed, { now })).toBe(
      true,
    );
    expect(
      matchesOfflineVisibility(activeArticleSnoozed, {
        filter: 'searchable',
        now,
      }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...activeArticleSnoozed, read: true },
        { filter: 'history', now },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...activeArticleSnoozed, hidden: true },
        { filter: 'hidden', now },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...activeArticleSnoozed, thumbs_down: true },
        { filter: 'rejected', now },
      ),
    ).toBe(true);
  });

  it('restores hidden and rejected cached articles and coalesces rejection intent', () => {
    const restored = applyMutationToArticle(
      {
        id: 'article-1',
        url: 'https://example.com/story',
        title: 'Story',
        hidden: true,
        thumbs_down: true,
      },
      'restore',
    );

    expect(restored).toMatchObject({ hidden: false, thumbs_down: false });
    expect(mutationDedupeKey('article-1', 'restore')).toBe('article-1:hide');
    expect(mutationDedupeKey('article-1', 'restore')).toBe(
      mutationDedupeKey('article-1', 'hide'),
    );
    expect(mutationDedupeKey('article-1', 'restore')).toBe(
      mutationDedupeKey('article-1', 'thumbs_down'),
    );
  });

  it('applies thumbs_up, unthumbs_up, boost, and unread offline mutations and groups dedupe keys', () => {
    const base = {
      id: 'article-1',
      url: 'https://example.com/story',
      title: 'Story',
      read: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: true,
    };

    expect(applyMutationToArticle(base, 'unread')).toMatchObject({
      read: false,
    });
    const liked = applyMutationToArticle(base, 'thumbs_up');
    expect(liked).toMatchObject({ thumbs_up: true, thumbs_down: false });
    expect(applyMutationToArticle(liked, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
    });
    expect(applyMutationToArticle(base, 'boost')).toMatchObject({
      thumbs_up: true,
      thumbs_down: false,
      hidden: false,
    });

    expect(mutationDedupeKey('article-1', 'thumbs_up')).toBe(
      mutationDedupeKey('article-1', 'unthumbs_up'),
    );
    expect(mutationDedupeKey('article-1', 'thumbs_up')).toBe(
      mutationDedupeKey('article-1', 'boost'),
    );
    expect(mutationDedupeKey('article-1', 'read')).toBe(
      mutationDedupeKey('article-1', 'unread'),
    );
  });

  it('clears automatic open hiding on unread while preserving model, manual, rejected, and cleared hides', () => {
    const openHidden = {
      id: 'open-hidden',
      url: 'https://example.com/open-hidden',
      title: 'Open hidden story',
      read: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      cleared_at: null,
      hide_reason: 'hide_on_open' as const,
    };
    const unreadOpen = applyMutationToArticle(openHidden, 'unread');
    expect(unreadOpen).toMatchObject({
      read: false,
      hidden: false,
      hide_reason: null,
    });
    expect(matchesOfflineVisibility(unreadOpen)).toBe(true);

    // Explicit offline hide before unread switches provenance to manual_hide and preserves hidden: true
    const explicitlyHidden = applyMutationToArticle(openHidden, 'hide');
    expect(explicitlyHidden).toMatchObject({
      hidden: true,
      hide_reason: 'manual_hide',
    });
    expect(applyMutationToArticle(explicitlyHidden, 'unread')).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'manual_hide',
    });

    // Model, manual, rejected, and cleared hides stay hidden when marked unread
    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'model-hidden',
          hide_reason: 'preference_model',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'preference_model',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'rejected-hidden',
          thumbs_down: true,
          hide_reason: 'rejected',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      thumbs_down: true,
      hide_reason: 'rejected',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'cleared-hidden',
          cleared_at: 12345,
          hide_reason: 'hide_on_open',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      cleared_at: 12345,
      hide_reason: 'hide_on_open',
    });
  });

  it('clears hidden on thumbs_up for rejected cached articles while preserving explicit hidden state', () => {
    expect(
      applyMutationToArticle(
        {
          id: 'rejected-cached',
          url: 'https://example.com/rejected',
          title: 'Rejected Story',
          hidden: true,
          thumbs_up: false,
          thumbs_down: true,
          rejected: true,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      hidden: false,
      thumbs_up: true,
      thumbs_down: false,
      rejected: false,
    });

    expect(
      applyMutationToArticle(
        {
          id: 'hidden-cached',
          url: 'https://example.com/hidden',
          title: 'Hidden Story',
          hidden: true,
          thumbs_up: false,
          thumbs_down: false,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      hidden: true,
      thumbs_up: true,
      thumbs_down: false,
    });
  });

  it('filters cached articles by feed_category when category options are provided', () => {
    const techArticle = {
      hidden: false,
      thumbs_down: false,
      feed_category: 'Tech',
    };
    const newsArticle = {
      hidden: false,
      thumbs_down: false,
      feed_category: 'News',
    };
    const uncategorized = {
      hidden: false,
      thumbs_down: false,
      feed_category: null,
    };

    expect(matchesOfflineVisibility(techArticle, { category: 'Tech' })).toBe(
      true,
    );
    expect(
      matchesOfflineVisibility(techArticle, { category: '\u3000tech\u00A0' }),
    ).toBe(true);
    expect(matchesOfflineVisibility(newsArticle, { category: 'Tech' })).toBe(
      false,
    );
    expect(matchesOfflineVisibility(uncategorized, { category: 'Tech' })).toBe(
      false,
    );
    expect(matchesOfflineVisibility(uncategorized, { category: '' })).toBe(
      true,
    );
    expect(
      matchesOfflineVisibility(
        { hidden: true, thumbs_down: false, feed_category: 'Tech' },
        { filter: 'hidden', category: 'Tech' },
      ),
    ).toBe(true);
  });

  it('preserves preference_model and hide_on_open reasons across non-visibility mutations and updates on explicit hide/reject/restore', () => {
    const autoHidden = {
      id: 'pref-1',
      url: 'https://example.com/pref',
      title: 'Auto-hidden story',
      read: false,
      saved: false,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      hide_reason: 'preference_model' as const,
    };

    expect(applyMutationToArticle(autoHidden, 'read')).toMatchObject({
      read: true,
      hidden: true,
      hide_reason: 'preference_model',
    });
    expect(applyMutationToArticle(autoHidden, 'save')).toMatchObject({
      saved: true,
      hidden: true,
      hide_reason: 'preference_model',
    });

    const explicitlyHidden = applyMutationToArticle(autoHidden, 'hide');
    expect(explicitlyHidden).toMatchObject({
      hidden: true,
      hide_reason: 'manual_hide',
    });

    const rejected = applyMutationToArticle(autoHidden, 'thumbs_down');
    expect(rejected).toMatchObject({
      hidden: true,
      thumbs_down: true,
      rejected: true,
      hide_reason: 'rejected',
    });

    expect(applyMutationToArticle(rejected, 'restore')).toMatchObject({
      hidden: false,
      thumbs_down: false,
      rejected: false,
      hide_reason: null,
    });
  });
  it('includes pure hide_on_open read items in history visibility and clears pure hide_on_open on unread', () => {
    const autoHiddenRead = {
      id: 'auto-1',
      url: 'https://example.com/auto',
      title: 'Auto Hidden',
      read: true,
      hidden: true,
      hide_on_open: true,
      thumbs_down: false,
      cleared_at: null,
    };
    const manualHiddenRead = {
      ...autoHiddenRead,
      id: 'manual-1',
      hide_on_open: false,
    };

    expect(matchesOfflineVisibility(autoHiddenRead)).toBe(false);
    expect(matchesOfflineVisibility(autoHiddenRead, 'history')).toBe(true);
    expect(matchesOfflineVisibility(manualHiddenRead, 'history')).toBe(false);
    expect(
      matchesOfflineVisibility(
        { ...autoHiddenRead, thumbs_down: true },
        'history',
      ),
    ).toBe(false);

    expect(applyMutationToArticle(autoHiddenRead, 'unread')).toMatchObject({
      read: false,
      read_at: null,
      hidden: false,
      hide_on_open: false,
    });
    expect(applyMutationToArticle(manualHiddenRead, 'unread')).toMatchObject({
      read: false,
      hidden: true,
    });
  });

  it('preserves filter_rule hides across open, unread, history, and searchable visibility even with stale hide_on_open', () => {
    const filterRuleArticle = {
      id: 'filter-rule-1',
      url: 'https://example.com/filter-rule-1',
      title: 'Rule-blocked story',
      read: false,
      saved: false,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      rejected: false,
      cleared_at: null,
      hide_reason: 'filter_rule' as const,
    };

    const afterOpen = applyMutationToArticle(filterRuleArticle, 'open', {
      hideOnOpen: true,
      timestamp: 1_700_000_500,
    });
    expect(afterOpen).toMatchObject({
      hidden: true,
      hide_reason: 'filter_rule',
    });
    expect(afterOpen.hide_on_open).not.toBe(true);

    const readFilterRuleWithStaleOpenFlag = {
      ...filterRuleArticle,
      read: true,
      read_at: 1_700_000_500,
      hide_on_open: true,
    };
    expect(
      matchesOfflineVisibility(readFilterRuleWithStaleOpenFlag, 'history'),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(readFilterRuleWithStaleOpenFlag, 'searchable'),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(readFilterRuleWithStaleOpenFlag, {
        showHidden: true,
      }),
    ).toBe(false);

    const afterUnread = applyMutationToArticle(
      readFilterRuleWithStaleOpenFlag,
      'unread',
    );
    expect(afterUnread).toMatchObject({
      read: false,
      read_at: null,
      hidden: true,
      hide_reason: 'filter_rule',
    });

    // Explicit hide, thumbs_down, unhide, and restore still update or clear filter_rule hides
    expect(applyMutationToArticle(filterRuleArticle, 'hide')).toMatchObject({
      hidden: true,
      hide_on_open: false,
      hide_reason: 'manual_hide',
    });
    expect(
      applyMutationToArticle(filterRuleArticle, 'thumbs_down'),
    ).toMatchObject({
      hidden: true,
      thumbs_down: true,
      rejected: true,
      hide_reason: 'rejected',
    });
    expect(applyMutationToArticle(filterRuleArticle, 'unhide')).toMatchObject({
      hidden: false,
      hide_on_open: false,
      hide_reason: null,
    });
    expect(applyMutationToArticle(filterRuleArticle, 'restore')).toMatchObject({
      hidden: false,
      hide_on_open: false,
      hide_reason: null,
    });
  });

  it('allows paused feed rows when feedId is set and restricts showHidden to preference_model auto-hidden items only', () => {
    const pausedUnread = {
      feed_id: 'feed-paused',
      feed_enabled: 0,
      hidden: false,
      thumbs_down: false,
      saved: false,
    };
    const pausedAutoHidden = {
      ...pausedUnread,
      hidden: true,
      hide_reason: 'preference_model' as const,
    };
    const pausedManualHidden = {
      ...pausedUnread,
      hidden: true,
      hide_reason: 'manual_hide' as const,
    };
    const pausedHideOnOpen = {
      ...pausedUnread,
      hidden: true,
      hide_on_open: true,
      hide_reason: 'hide_on_open' as const,
    };
    const pausedHiddenWithoutReason = {
      ...pausedUnread,
      hidden: true,
    };
    const pausedRejected = {
      ...pausedUnread,
      hidden: true,
      thumbs_down: true,
      rejected: true,
      hide_reason: 'preference_model' as const,
    };

    expect(matchesOfflineVisibility(pausedUnread)).toBe(false);
    expect(
      matchesOfflineVisibility(pausedUnread, { feedId: 'feed-paused' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(pausedUnread, { feedId: 'other-feed' }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedAutoHidden, { feedId: 'feed-paused' }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedManualHidden, { feedId: 'feed-paused' }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedRejected, { feedId: 'feed-paused' }),
    ).toBe(false);

    expect(
      matchesOfflineVisibility(pausedAutoHidden, {
        feedId: 'feed-paused',
        showHidden: true,
      }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(pausedUnread, {
        feedId: 'feed-paused',
        showHidden: true,
      }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedManualHidden, {
        feedId: 'feed-paused',
        showHidden: true,
      }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedHideOnOpen, {
        feedId: 'feed-paused',
        showHidden: true,
      }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedHiddenWithoutReason, {
        feedId: 'feed-paused',
        showHidden: true,
      }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(pausedRejected, {
        feedId: 'feed-paused',
        showHidden: true,
      }),
    ).toBe(false);
  });

  it('clears matched_features when offline mutations leave preference_model hidden state', () => {
    const autoHidden = {
      id: 'auto-1',
      url: 'https://example.com/auto-1',
      title: 'Auto-hidden story',
      hidden: true,
      hide_reason: 'preference_model' as const,
      matched_features: [
        {
          id: 'pref-1',
          type: 'topic',
          label: 'crypto',
          contribution: -1.8,
          active: true,
        },
      ],
    };

    expect(applyMutationToArticle(autoHidden, 'save').matched_features).toEqual(
      autoHidden.matched_features,
    );
    expect(
      applyMutationToArticle(autoHidden, 'unhide').matched_features,
    ).toBeUndefined();
    expect(
      applyMutationToArticle(autoHidden, 'restore').matched_features,
    ).toBeUndefined();
    expect(
      applyMutationToArticle(autoHidden, 'boost').matched_features,
    ).toBeUndefined();
    expect(
      applyMutationToArticle(autoHidden, 'hide').matched_features,
    ).toBeUndefined();
    expect(
      applyMutationToArticle(autoHidden, 'thumbs_down').matched_features,
    ).toBeUndefined();
  });

  it('clears filter_rule metadata when offline mutations leave filter_rule hidden state', () => {
    const filterHidden = {
      id: 'filter-1',
      url: 'https://example.com/filter-1',
      title: 'Filter-hidden story',
      hidden: true,
      hide_reason: 'filter_rule' as const,
      filter_rule_match: 'sponsored',
      filter_rule_type: 'block' as const,
      filter_rule_scope: 'feed' as const,
    };

    const saved = applyMutationToArticle(filterHidden, 'save');
    expect(saved.filter_rule_match).toBe('sponsored');
    expect(saved.filter_rule_type).toBe('block');
    expect(saved.filter_rule_scope).toBe('feed');

    const thumbedUp = applyMutationToArticle(filterHidden, 'thumbs_up');
    expect(thumbedUp.hidden).toBe(true);
    expect(thumbedUp.hide_reason).toBe('filter_rule');
    expect(thumbedUp.filter_rule_match).toBe('sponsored');
    expect(thumbedUp.filter_rule_type).toBe('block');
    expect(thumbedUp.filter_rule_scope).toBe('feed');

    for (const mutation of [
      'unhide',
      'restore',
      'boost',
      'hide',
      'thumbs_down',
    ] as const) {
      const next = applyMutationToArticle(filterHidden, mutation);
      expect(next.filter_rule_match).toBeUndefined();
      expect(next.filter_rule_type).toBeUndefined();
      expect(next.filter_rule_scope).toBeUndefined();
    }
  });

  it('produces identical local article flags between raw and compacted multi-domain sequences', () => {
    const flagsOf = (article: ReturnType<typeof applyMutationToArticle>) => ({
      read: Boolean(article.read),
      hidden: Boolean(article.hidden),
      rejected: Boolean(article.rejected ?? article.thumbs_down),
      thumbsUp: Boolean(article.thumbs_up),
      boosted: Boolean(article.boosted),
      thumbsDown: Boolean(article.thumbs_down),
    });
    const runSequence = (
      initial: Parameters<typeof applyMutationToArticle>[0],
      steps: Array<{
        type: Parameters<typeof applyMutationToArticle>[1];
        hideOnOpen?: boolean;
      }>,
    ) =>
      steps.reduce(
        (acc, step, index) =>
          applyMutationToArticle(acc, step.type, {
            hideOnOpen: step.hideOnOpen,
            timestamp: 10_000 + index,
          }),
        initial,
      );

    const rejectedBase = {
      id: 'seq-rejected',
      url: 'https://example.com/rejected',
      title: 'Rejected Base',
      read: false,
      hidden: true,
      rejected: true,
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      hide_reason: 'rejected' as const,
    };
    const manualHiddenBase = {
      id: 'seq-manual-hidden',
      url: 'https://example.com/manual-hidden',
      title: 'Manual Hidden Base',
      read: false,
      hidden: true,
      rejected: false,
      thumbs_up: false,
      boosted: false,
      thumbs_down: false,
      hide_reason: 'manual_hide' as const,
    };
    const boostedBase = {
      id: 'seq-boosted',
      url: 'https://example.com/boosted',
      title: 'Boosted Base',
      read: false,
      hidden: false,
      rejected: false,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
    };
    const openHiddenBase = {
      id: 'seq-open-hidden',
      url: 'https://example.com/open-hidden',
      title: 'Open Hidden Base',
      read: true,
      hidden: true,
      hide_on_open: true,
      hide_reason: 'hide_on_open' as const,
      rejected: false,
      thumbs_up: false,
      boosted: false,
      thumbs_down: false,
      cleared_at: null,
    };
    const unreadFreshBase = {
      id: 'seq-fresh',
      url: 'https://example.com/fresh',
      title: 'Fresh Base',
      read: false,
      hidden: false,
      rejected: false,
      thumbs_up: false,
      boosted: false,
      thumbs_down: false,
    };

    // 1. [boost, unthumbs_up] -> [restore, unthumbs_up]
    expect(
      flagsOf(
        runSequence(rejectedBase, [{ type: 'boost' }, { type: 'unthumbs_up' }]),
      ),
    ).toEqual(
      flagsOf(
        runSequence(rejectedBase, [
          { type: 'restore' },
          { type: 'unthumbs_up' },
        ]),
      ),
    );

    // 2. [thumbs_up, unthumbs_up] on rejected (unrejects + unhides) vs manually hidden (preserves hide)
    expect(
      flagsOf(
        runSequence(rejectedBase, [
          { type: 'thumbs_up' },
          { type: 'unthumbs_up' },
        ]),
      ),
    ).toEqual({
      read: false,
      hidden: false,
      rejected: false,
      thumbsUp: false,
      boosted: false,
      thumbsDown: false,
    });
    expect(
      flagsOf(
        runSequence(manualHiddenBase, [
          { type: 'thumbs_up' },
          { type: 'unthumbs_up' },
        ]),
      ),
    ).toEqual({
      read: false,
      hidden: true,
      rejected: false,
      thumbsUp: false,
      boosted: false,
      thumbsDown: false,
    });

    // 3. [boost, thumbs_up] -> [boost]
    expect(
      flagsOf(
        runSequence(manualHiddenBase, [
          { type: 'boost' },
          { type: 'thumbs_up' },
        ]),
      ),
    ).toEqual(flagsOf(runSequence(manualHiddenBase, [{ type: 'boost' }])));

    // 4. [thumbs_down, hide] -> [thumbs_down]
    expect(
      flagsOf(
        runSequence(boostedBase, [{ type: 'thumbs_down' }, { type: 'hide' }]),
      ),
    ).toEqual(flagsOf(runSequence(boostedBase, [{ type: 'thumbs_down' }])));

    // 5. [unread, read] clears hide_on_open before marking read
    expect(
      flagsOf(
        runSequence(openHiddenBase, [{ type: 'unread' }, { type: 'read' }]),
      ),
    ).toEqual({
      read: true,
      hidden: false,
      rejected: false,
      thumbsUp: false,
      boosted: false,
      thumbsDown: false,
    });

    // 6. [thumbs_down, restore] -> [unthumbs_up, restore] and [thumbs_down, unhide] -> [unthumbs_up, unhide]
    expect(
      flagsOf(
        runSequence(boostedBase, [
          { type: 'thumbs_down' },
          { type: 'restore' },
        ]),
      ),
    ).toEqual(
      flagsOf(
        runSequence(boostedBase, [
          { type: 'unthumbs_up' },
          { type: 'restore' },
        ]),
      ),
    );
    expect(
      flagsOf(
        runSequence(boostedBase, [{ type: 'thumbs_down' }, { type: 'unhide' }]),
      ),
    ).toEqual(
      flagsOf(
        runSequence(boostedBase, [{ type: 'unthumbs_up' }, { type: 'unhide' }]),
      ),
    );

    // Open and boost visibility combinations
    expect(
      flagsOf(
        runSequence(unreadFreshBase, [
          { type: 'open', hideOnOpen: true },
          { type: 'unread' },
        ]),
      ),
    ).toEqual(flagsOf(runSequence(unreadFreshBase, [{ type: 'unread' }])));
    expect(
      flagsOf(
        runSequence(unreadFreshBase, [
          { type: 'open', hideOnOpen: true },
          { type: 'thumbs_down' },
        ]),
      ),
    ).toEqual({
      read: true,
      hidden: true,
      rejected: true,
      thumbsUp: false,
      boosted: false,
      thumbsDown: true,
    });
    expect(
      flagsOf(
        runSequence(unreadFreshBase, [
          { type: 'open', hideOnOpen: true },
          { type: 'read' },
        ]),
      ),
    ).toEqual(
      flagsOf(
        runSequence(unreadFreshBase, [{ type: 'open', hideOnOpen: true }]),
      ),
    );
    expect(
      flagsOf(
        runSequence(unreadFreshBase, [
          { type: 'open', hideOnOpen: true },
          { type: 'restore' },
        ]),
      ),
    ).toEqual(
      flagsOf(
        runSequence(unreadFreshBase, [
          { type: 'open', hideOnOpen: false },
          { type: 'restore' },
        ]),
      ),
    );
    expect(
      flagsOf(runSequence(rejectedBase, [{ type: 'boost' }, { type: 'hide' }])),
    ).toEqual({
      read: false,
      hidden: true,
      rejected: false,
      thumbsUp: true,
      boosted: true,
      thumbsDown: false,
    });
  });

  it('excludes feed_hide_globally articles from unscoped views while keeping feed-scoped, category-scoped, and history views visible', () => {
    const hiddenGloballyBool = {
      feed_id: 'feed-noisy',
      feed_category: 'Systems',
      feed_enabled: true,
      feed_hide_globally: true,
      read: false,
      hidden: false,
      thumbs_down: false,
    };
    const hiddenGloballyNumeric = {
      ...hiddenGloballyBool,
      feed_hide_globally: 1,
    };
    const hiddenGloballyRead = {
      ...hiddenGloballyBool,
      read: true,
    };
    const legacyMissingFlag = {
      feed_id: 'feed-legacy',
      feed_category: 'Systems',
      feed_enabled: true,
      read: false,
      hidden: false,
      thumbs_down: false,
    };

    // Unscoped global views reject both boolean true and numeric 1
    expect(matchesOfflineVisibility(hiddenGloballyBool)).toBe(false);
    expect(matchesOfflineVisibility(hiddenGloballyNumeric)).toBe(false);
    expect(matchesOfflineVisibility(hiddenGloballyBool, 'searchable')).toBe(
      false,
    );

    // Feed-scoped, category-scoped, and history views remain visible
    expect(
      matchesOfflineVisibility(hiddenGloballyBool, { feedId: 'feed-noisy' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(hiddenGloballyNumeric, { feedId: 'feed-noisy' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(hiddenGloballyBool, { category: 'Systems' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(hiddenGloballyNumeric, { category: 'systems' }),
    ).toBe(true);
    expect(matchesOfflineVisibility(hiddenGloballyRead, 'history')).toBe(true);

    // Legacy cached records without feed_hide_globally default to visible
    expect(matchesOfflineVisibility(legacyMissingFlag)).toBe(true);
    expect(
      matchesOfflineVisibility({
        ...legacyMissingFlag,
        feed_hide_globally: false,
      }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility({
        ...legacyMissingFlag,
        feed_hide_globally: 0,
      }),
    ).toBe(true);
  });
});
