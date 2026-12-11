import { describe, expect, it } from 'vitest';
import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  type DigestArticle,
  type WeeklyDigestResult,
} from '#lib/digest-types.ts';
import type { OfflineArticle } from '#lib/offline/index.ts';
import {
  applyDigestTriage,
  applyOfflineArticleUpdateToDigest,
  applyOptimisticDigestOpen,
  deriveDigestActiveFeeds,
  findDigestArticle,
  getDigestBriefingIdentity,
  isBoundedDigest,
  matchesDigestBriefingIdentity,
  undoDigestTriage,
} from './digest-triage.ts';

function makeArticle(overrides: Partial<DigestArticle> = {}): DigestArticle {
  const id = overrides.id ?? 'art-1';
  const feedId = overrides.feed_id ?? 'feed-alpha';
  return {
    id,
    feed_id: feedId,
    url: `https://example.com/${id}`,
    title: `Story ${id}`,
    summary: `Summary for ${id}`,
    feed_title: overrides.feed_title ?? 'Alpha Systems',
    published_at: 1_700_000_000_000,
    fetched_at: 1_700_000_000_000,
    read: 0,
    saved: 0,
    hidden: 0,
    thumbs_up: 0,
    thumbs_down: 0,
    ...overrides,
  };
}

function makeDigest(
  articles: DigestArticle[],
  overrides: Partial<WeeklyDigestResult> = {},
): WeeklyDigestResult {
  const activeFeeds =
    overrides.activeFeeds ?? deriveDigestActiveFeeds(articles);
  const read = articles.filter((item) => Boolean(item.read)).length;
  const unread = articles.length - read;
  const saved = articles.filter((item) => Boolean(item.saved)).length;
  const hiddenRead = articles.filter(
    (item) => Boolean(item.read) && Boolean(item.hidden),
  ).length;
  const totalArticles = overrides.totalArticles ?? articles.length;
  const eligibleArticles =
    overrides.inclusionCounts?.eligibleArticles ?? totalArticles;
  const deduplicatedArticles =
    overrides.deduplicatedArticles ??
    overrides.inclusionCounts?.deduplicatedArticles ??
    totalArticles;

  return {
    headline: 'Calm Daily Briefing',
    summary: 'Daily summary',
    takeaways: [],
    themes: [],
    topStories: [],
    missedStories: [],
    activeFeeds,
    allArticles: articles,
    totalArticles,
    totalFeeds: overrides.totalFeeds ?? activeFeeds.length,
    unreadArticles: overrides.unreadArticles ?? unread,
    savedArticles: overrides.savedArticles ?? saved,
    windowStart: 1_700_000_000_000,
    windowEnd: 1_700_600_000_000,
    generatedAt: 1_700_600_000_000,
    cacheHit: false,
    aiEnabled: true,
    aiGenerated: true,
    synthesisStatus: 'ai',
    windowDays: 7,
    totalPages: 1,
    limit: 60,
    briefing: {
      headline: 'Calm Daily Briefing',
      summary: 'Daily summary',
      topSignal: [],
      worthYourTime: [],
      whatChanged: [],
      uncertainty: [],
    },
    inclusionCounts: {
      ...EMPTY_DIGEST_INCLUSION_COUNTS,
      windowArticles: totalArticles,
      eligibleArticles,
      read,
      unread,
      visibleUnread: unread,
      saved,
      hiddenRead,
      deduplicatedArticles,
      duplicateArticles: Math.max(0, eligibleArticles - deduplicatedArticles),
      ...overrides.inclusionCounts,
    },
    history: [],
    deduplicatedArticles,
    category: null,
    feedId: null,
    signature: 'sig-1',
    isHistorical: false,
    ...overrides,
  };
}

function makeOfflineArticle(
  article: DigestArticle,
  overrides: Partial<OfflineArticle> = {},
): OfflineArticle {
  return {
    id: article.id,
    url: article.url,
    title: article.title,
    summary: article.summary,
    feed_id: article.feed_id,
    feed_title: article.feed_title,
    published_at: article.published_at,
    fetched_at: article.fetched_at,
    read: Boolean(article.read),
    saved: Boolean(article.saved),
    hidden: Boolean(article.hidden),
    thumbs_up: Boolean(article.thumbs_up),
    thumbs_down: Boolean(article.thumbs_down),
    ...overrides,
  };
}

describe('digest-triage reducer', () => {
  it('updates activeFeeds, decrements totalFeeds, and prunes empty themes when hiding or disliking the final story', () => {
    const storyA = makeArticle({
      id: 'art-a',
      feed_id: 'feed-beta',
      feed_title: 'Beta Policy',
      read: 0,
      saved: 0,
    });
    const storyB = makeArticle({
      id: 'art-b',
      feed_id: 'feed-alpha',
      feed_title: 'Alpha Systems',
      read: 1,
      saved: 0,
    });
    const storyC = makeArticle({
      id: 'art-c',
      feed_id: 'feed-alpha',
      feed_title: 'Alpha Systems',
      read: 0,
      saved: 1,
    });

    const initial = makeDigest([storyA, storyB, storyC], {
      themes: [
        {
          name: 'Policy',
          summary: 'Only Beta Policy story',
          articles: [storyA],
        },
        {
          name: 'Grid Storage',
          summary: 'Alpha stories',
          articles: [storyB, storyC],
        },
      ],
      briefing: {
        headline: 'Briefing',
        summary: 'Summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Important',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const { digest: afterHide, undo } = applyDigestTriage(
      initial,
      'art-a',
      'hide',
    );

    expect(undo).not.toBeNull();
    expect(afterHide.totalArticles).toBe(2);
    expect(afterHide.totalFeeds).toBe(1);
    expect(afterHide.activeFeeds).toEqual([
      { feedId: 'feed-alpha', title: 'Alpha Systems', count: 2 },
    ]);
    expect(afterHide.themes.map((t) => t.name)).toEqual(['Grid Storage']);
    expect(afterHide.briefing.topSignal).toEqual([]);
    expect(afterHide.inclusionCounts.eligibleArticles).toBe(2);
    expect(afterHide.inclusionCounts.read).toBe(1);
    expect(afterHide.inclusionCounts.unread).toBe(1);
    expect(afterHide.inclusionCounts.saved).toBe(1);

    const { digest: afterDislike } = applyDigestTriage(
      afterHide,
      'art-b',
      'thumbs_down',
    );
    expect(afterDislike.totalFeeds).toBe(1);
    expect(afterDislike.activeFeeds).toEqual([
      { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
    ]);
    expect(afterDislike.themes).toHaveLength(1);
    expect(afterDislike.themes[0].articles.map((a) => a.id)).toEqual(['art-c']);
  });

  it('applies exact deltas on bounded cached briefings for both optimistic triage and offline article updates', () => {
    const storyA = makeArticle({
      id: 'art-a',
      feed_id: 'feed-alpha',
      feed_title: 'Alpha Systems',
      read: 0,
      saved: 0,
    });
    const storyB = makeArticle({
      id: 'art-b',
      feed_id: 'feed-beta',
      feed_title: 'Beta Policy',
      read: 1,
      saved: 1,
      hidden: 1,
    });

    const bounded = makeDigest([storyA, storyB], {
      totalArticles: 100,
      totalFeeds: 5,
      unreadArticles: 70,
      savedArticles: 12,
      deduplicatedArticles: 85,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 40 },
        { feedId: 'feed-gamma', title: 'Gamma Research', count: 30 },
        { feedId: 'feed-delta', title: 'Delta News', count: 20 },
        { feedId: 'feed-epsilon', title: 'Epsilon Daily', count: 9 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 110,
        eligibleArticles: 100,
        read: 30,
        unread: 70,
        visibleUnread: 70,
        saved: 12,
        hiddenRead: 4,
        deduplicatedArticles: 85,
        duplicateArticles: 15,
      },
    });

    expect(isBoundedDigest(bounded)).toBe(true);

    // 1. Mark storyA read via optimistic triage -> delta only, not partial recount
    const { digest: afterRead } = applyDigestTriage(bounded, 'art-a', 'read');
    expect(afterRead.inclusionCounts.eligibleArticles).toBe(100);
    expect(afterRead.inclusionCounts.read).toBe(31);
    expect(afterRead.inclusionCounts.unread).toBe(69);
    expect(afterRead.unreadArticles).toBe(69);
    expect(afterRead.inclusionCounts.saved).toBe(12);
    expect(afterRead.inclusionCounts.deduplicatedArticles).toBe(85);
    expect(afterRead.inclusionCounts.duplicateArticles).toBe(15);

    // 2. Save storyA via offline article update -> delta only
    const afterOfflineSave = applyOfflineArticleUpdateToDigest(
      afterRead,
      makeOfflineArticle(storyA, { read: true, saved: true }),
    );
    expect(afterOfflineSave.inclusionCounts.read).toBe(31);
    expect(afterOfflineSave.inclusionCounts.unread).toBe(69);
    expect(afterOfflineSave.inclusionCounts.saved).toBe(13);
    expect(afterOfflineSave.savedArticles).toBe(13);

    // 3. Hide storyB (the last story of feed-beta, which was read+saved+hiddenRead)
    const { digest: afterHideBeta, undo: undoBeta } = applyDigestTriage(
      afterOfflineSave,
      'art-b',
      'hide',
    );
    expect(afterHideBeta.totalArticles).toBe(99);
    expect(afterHideBeta.inclusionCounts.eligibleArticles).toBe(99);
    expect(afterHideBeta.inclusionCounts.read).toBe(30);
    expect(afterHideBeta.inclusionCounts.unread).toBe(69);
    expect(afterHideBeta.inclusionCounts.saved).toBe(12);
    expect(afterHideBeta.inclusionCounts.hiddenRead).toBe(3);
    expect(afterHideBeta.inclusionCounts.deduplicatedArticles).toBe(84);
    expect(afterHideBeta.inclusionCounts.duplicateArticles).toBe(15);
    expect(afterHideBeta.totalFeeds).toBe(4);
    expect(
      afterHideBeta.activeFeeds.find((f) => f.feedId === 'feed-beta'),
    ).toBeUndefined();

    // 4. Undo hiding storyB restores Beta Policy and reverses exact deltas while keeping storyA's read+saved state
    const afterUndoBeta = undoDigestTriage(afterHideBeta, undoBeta!);
    expect(afterUndoBeta.totalArticles).toBe(100);
    expect(afterUndoBeta.inclusionCounts.eligibleArticles).toBe(100);
    expect(afterUndoBeta.inclusionCounts.read).toBe(31);
    expect(afterUndoBeta.inclusionCounts.unread).toBe(69);
    expect(afterUndoBeta.inclusionCounts.saved).toBe(13);
    expect(afterUndoBeta.inclusionCounts.hiddenRead).toBe(4);
    expect(afterUndoBeta.totalFeeds).toBe(5);
    expect(
      afterUndoBeta.activeFeeds.find((f) => f.feedId === 'feed-beta'),
    ).toEqual({ feedId: 'feed-beta', title: 'Beta Policy', count: 1 });
    expect(findDigestArticle(afterUndoBeta, 'art-a')?.saved).toBe(1);
    expect(findDigestArticle(afterUndoBeta, 'art-a')?.read).toBe(1);
  });

  it('restores only the undone earlier story, its pruned theme, and its source count while preserving later triage actions', () => {
    const storyA = makeArticle({
      id: 'art-a',
      feed_id: 'feed-beta',
      feed_title: 'Beta Policy',
      read: 0,
      saved: 0,
    });
    const storyB = makeArticle({
      id: 'art-b',
      feed_id: 'feed-alpha',
      feed_title: 'Alpha Systems',
      read: 0,
      saved: 0,
    });
    const storyC = makeArticle({
      id: 'art-c',
      feed_id: 'feed-gamma',
      feed_title: 'Gamma Research',
      read: 0,
      saved: 0,
    });

    const initial = makeDigest([storyA, storyB, storyC], {
      themes: [
        { name: 'Policy', summary: 'Policy theme', articles: [storyA] },
        { name: 'Grid Storage', summary: 'Grid theme', articles: [storyB] },
        { name: 'Compilers', summary: 'Compiler theme', articles: [storyC] },
      ],
      briefing: {
        headline: 'Briefing',
        summary: 'Summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
          {
            article: storyB,
            reason: 'Grid expansion',
            status: 'ongoing',
            sourceCount: 2,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [
          {
            article: storyC,
            reason: 'Compiler gains',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-c'],
          },
        ],
        whatChanged: [],
        uncertainty: [],
      },
    });

    // Step 1: Hide story A (prunes Policy theme and Beta Policy feed)
    const step1 = applyDigestTriage(initial, 'art-a', 'hide');
    expect(step1.digest.themes.map((t) => t.name)).toEqual([
      'Grid Storage',
      'Compilers',
    ]);
    expect(step1.digest.totalFeeds).toBe(2);

    // Step 2: Save story B
    const step2 = applyDigestTriage(step1.digest, 'art-b', 'save');
    expect(findDigestArticle(step2.digest, 'art-b')?.saved).toBe(1);
    expect(step2.digest.savedArticles).toBe(1);

    // Step 3: Hide story C (prunes Compilers theme and Gamma Research feed)
    const step3 = applyDigestTriage(step2.digest, 'art-c', 'hide');
    expect(step3.digest.themes.map((t) => t.name)).toEqual(['Grid Storage']);
    expect(step3.digest.totalFeeds).toBe(1);

    // Step 4: Undo step 1 (story A) out of order!
    const restored = undoDigestTriage(step3.digest, step1.undo!);

    // Story A is back in allArticles, topSignal, Policy theme, and activeFeeds
    expect(restored.allArticles.map((a) => a.id)).toEqual(['art-a', 'art-b']);
    expect(restored.briefing.topSignal.map((s) => s.article.id)).toEqual([
      'art-a',
      'art-b',
    ]);
    expect(restored.themes.map((t) => t.name)).toEqual([
      'Policy',
      'Grid Storage',
    ]);
    expect(restored.totalFeeds).toBe(2);
    expect(restored.activeFeeds).toEqual([
      { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
      { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
    ]);

    // Story B retains its newer saved state, and story C remains hidden!
    expect(findDigestArticle(restored, 'art-b')?.saved).toBe(1);
    expect(restored.briefing.topSignal[1].article.saved).toBe(1);
    expect(restored.themes[1].articles[0].saved).toBe(1);
    expect(restored.savedArticles).toBe(1);
    expect(restored.inclusionCounts.saved).toBe(1);
    expect(findDigestArticle(restored, 'art-c')).toBeNull();
    expect(restored.briefing.worthYourTime).toEqual([]);
  });

  it('guards against duplicate re-insertion and ignores non-removal undo if article was later hidden', () => {
    const storyA = makeArticle({ id: 'art-a', saved: 0 });
    const storyB = makeArticle({ id: 'art-b', saved: 0 });
    const initial = makeDigest([storyA, storyB]);

    // Save A, then hide A, then undo save A -> should be a no-op
    const afterSave = applyDigestTriage(initial, 'art-a', 'save');
    const afterHide = applyDigestTriage(afterSave.digest, 'art-a', 'hide');
    const afterLateSaveUndo = undoDigestTriage(
      afterHide.digest,
      afterSave.undo!,
    );
    expect(afterLateSaveUndo).toBe(afterHide.digest);

    // Undo hide A twice -> second call is a no-op (no duplicate storyA)
    const afterFirstUndo = undoDigestTriage(afterHide.digest, afterHide.undo!);
    const afterSecondUndo = undoDigestTriage(afterFirstUndo, afterHide.undo!);
    expect(afterSecondUndo).toBe(afterFirstUndo);
    expect(afterSecondUndo.allArticles.map((a) => a.id)).toEqual([
      'art-a',
      'art-b',
    ]);
  });

  it('delegates offline exclusion updates to triage removal (pruning feeds and themes)', () => {
    const storyA = makeArticle({
      id: 'art-a',
      feed_id: 'feed-beta',
      feed_title: 'Beta Policy',
    });
    const storyB = makeArticle({
      id: 'art-b',
      feed_id: 'feed-alpha',
      feed_title: 'Alpha Systems',
    });
    const initial = makeDigest([storyA, storyB], {
      themes: [
        { name: 'Policy', summary: 'Policy', articles: [storyA] },
        { name: 'Grid', summary: 'Grid', articles: [storyB] },
      ],
    });

    const updated = applyOfflineArticleUpdateToDigest(
      initial,
      makeOfflineArticle(storyA, { hidden: true, hide_reason: 'manual_hide' }),
    );
    expect(updated.totalArticles).toBe(1);
    expect(updated.totalFeeds).toBe(1);
    expect(updated.activeFeeds).toEqual([
      { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
    ]);
    expect(updated.themes.map((t) => t.name)).toEqual(['Grid']);
  });

  it('rejects removal and non-removal undo when any briefing identity field differs', () => {
    const storyA = makeArticle({
      id: 'art-a',
      feed_id: 'feed-beta',
      feed_title: 'Beta Policy',
      saved: 0,
    });
    const storyB = makeArticle({
      id: 'art-b',
      feed_id: 'feed-alpha',
      feed_title: 'Alpha Systems',
      saved: 0,
    });
    const sourceDigest = makeDigest([storyA, storyB], {
      windowDays: 7,
      category: 'tech',
      feedId: null,
      signature: 'sig-source',
      isHistorical: false,
      generatedAt: 1_700_600_000_000,
      themes: [
        { name: 'Policy', summary: 'Policy', articles: [storyA] },
        { name: 'Grid', summary: 'Grid', articles: [storyB] },
      ],
    });

    const sourceIdentity = getDigestBriefingIdentity(sourceDigest);
    expect(sourceIdentity).toEqual({
      windowDays: 7,
      category: 'tech',
      feedId: null,
      signature: 'sig-source',
      isHistorical: false,
      generatedAt: 1_700_600_000_000,
    });
    expect(matchesDigestBriefingIdentity(sourceDigest, sourceIdentity)).toBe(
      true,
    );

    const hideResult = applyDigestTriage(sourceDigest, 'art-a', 'hide');
    expect(hideResult.undo?.briefingIdentity).toEqual(sourceIdentity);

    const saveResult = applyDigestTriage(sourceDigest, 'art-b', 'save');
    expect(saveResult.undo?.briefingIdentity).toEqual(sourceIdentity);

    const mismatchedOverrides: Array<Partial<WeeklyDigestResult>> = [
      { windowDays: 14 },
      { category: 'science' },
      { feedId: 'feed-alpha' },
      { signature: 'sig-other' },
      { isHistorical: true },
      { generatedAt: 1_700_700_000_000 },
    ];

    for (const override of mismatchedOverrides) {
      const otherRemovalTarget = makeDigest([storyB], {
        windowDays: 7,
        category: 'tech',
        feedId: null,
        signature: 'sig-source',
        isHistorical: false,
        generatedAt: 1_700_600_000_000,
        ...override,
      });
      expect(
        matchesDigestBriefingIdentity(otherRemovalTarget, sourceIdentity),
      ).toBe(false);
      expect(undoDigestTriage(otherRemovalTarget, hideResult.undo!)).toBe(
        otherRemovalTarget,
      );

      const otherNonRemovalTarget = makeDigest(
        [makeArticle({ ...storyB, saved: 1 })],
        {
          windowDays: 7,
          category: 'tech',
          feedId: null,
          signature: 'sig-source',
          isHistorical: false,
          generatedAt: 1_700_600_000_000,
          ...override,
        },
      );
      expect(undoDigestTriage(otherNonRemovalTarget, saveResult.undo!)).toBe(
        otherNonRemovalTarget,
      );
    }

    // Returning to the exact same briefing identity restores normally
    const restoredHide = undoDigestTriage(hideResult.digest, hideResult.undo!);
    expect(restoredHide.allArticles.map((a) => a.id)).toEqual([
      'art-a',
      'art-b',
    ]);
    const restoredSave = undoDigestTriage(saveResult.digest, saveResult.undo!);
    expect(findDigestArticle(restoredSave, 'art-b')?.saved).toBe(0);
  });

  describe('applyOptimisticDigestOpen', () => {
    it('recounts unbounded digests and patches stories, themes, and briefing collections', () => {
      const storyA = makeArticle({ id: 'art-a', read: 0, saved: 1, hidden: 0 });
      const storyB = makeArticle({ id: 'art-b', read: 0, saved: 0, hidden: 0 });
      const storyEntry = {
        article: storyA,
        reason: 'Key signal',
        status: 'new' as const,
        sourceCount: 1,
        relatedArticleIds: ['art-a'],
      };
      const initial = makeDigest([storyA, storyB], {
        topStories: [storyEntry],
        missedStories: [storyEntry],
        themes: [{ name: 'Policy', summary: 'Policy', articles: [storyA] }],
        briefing: {
          headline: 'Briefing',
          summary: 'Summary',
          topSignal: [storyEntry],
          worthYourTime: [storyEntry],
          whatChanged: [storyEntry],
          uncertainty: [],
        },
      });

      const updated = applyOptimisticDigestOpen(initial, 'art-a', false);

      expect(updated.allArticles[0].read).toBe(1);
      expect(updated.allArticles[0].hidden).toBe(0);
      expect(updated.topStories[0].article.read).toBe(1);
      expect(updated.missedStories[0].article.read).toBe(1);
      expect(updated.themes[0].articles[0].read).toBe(1);
      expect(updated.briefing.topSignal[0].article.read).toBe(1);
      expect(updated.briefing.worthYourTime[0].article.read).toBe(1);
      expect(updated.briefing.whatChanged[0].article.read).toBe(1);
      expect(updated.unreadArticles).toBe(1);
      expect(updated.savedArticles).toBe(1);
      expect(updated.inclusionCounts.read).toBe(1);
      expect(updated.inclusionCounts.unread).toBe(1);
      expect(updated.inclusionCounts.visibleUnread).toBe(1);
      expect(updated.inclusionCounts.saved).toBe(1);
      expect(updated.inclusionCounts.hiddenRead).toBe(0);
    });

    it('uses bounded deltas when totalArticles exceeds allArticles.length even if eligibleArticles does not', () => {
      const storyA = makeArticle({ id: 'art-a', read: 0, saved: 0, hidden: 0 });
      const storyB = makeArticle({ id: 'art-b', read: 1, saved: 1, hidden: 0 });
      const bounded = makeDigest([storyA, storyB], {
        totalArticles: 25,
        unreadArticles: 15,
        savedArticles: 4,
        inclusionCounts: {
          ...EMPTY_DIGEST_INCLUSION_COUNTS,
          eligibleArticles: 2,
          read: 10,
          unread: 15,
          visibleUnread: 15,
          saved: 4,
          hiddenRead: 2,
        },
      });

      expect(isBoundedDigest(bounded)).toBe(true);

      const updated = applyOptimisticDigestOpen(bounded, 'art-a', false);
      expect(updated.allArticles[0].read).toBe(1);
      expect(updated.unreadArticles).toBe(14);
      expect(updated.savedArticles).toBe(4);
      expect(updated.inclusionCounts.read).toBe(11);
      expect(updated.inclusionCounts.unread).toBe(14);
      expect(updated.inclusionCounts.visibleUnread).toBe(14);
      expect(updated.inclusionCounts.saved).toBe(4);
      expect(updated.inclusionCounts.hiddenRead).toBe(2);
    });

    it('sets hidden and increments hiddenRead when willAutoHide is true across unbounded and bounded digests', () => {
      const storyA = makeArticle({ id: 'art-a', read: 0, hidden: 0 });
      const storyB = makeArticle({ id: 'art-b', read: 1, hidden: 0 });
      const unbounded = makeDigest([storyA, storyB]);

      const afterUnbounded = applyOptimisticDigestOpen(
        unbounded,
        'art-a',
        true,
      );
      expect(afterUnbounded.allArticles[0].read).toBe(1);
      expect(afterUnbounded.allArticles[0].hidden).toBe(1);
      expect(afterUnbounded.inclusionCounts.read).toBe(2);
      expect(afterUnbounded.inclusionCounts.unread).toBe(0);
      expect(afterUnbounded.inclusionCounts.hiddenRead).toBe(1);

      const bounded = makeDigest([storyA, storyB], {
        totalArticles: 40,
        unreadArticles: 20,
        savedArticles: 3,
        inclusionCounts: {
          ...EMPTY_DIGEST_INCLUSION_COUNTS,
          eligibleArticles: 40,
          read: 20,
          unread: 20,
          visibleUnread: 20,
          saved: 3,
          hiddenRead: 5,
        },
      });

      const afterBounded = applyOptimisticDigestOpen(bounded, 'art-a', true);
      expect(afterBounded.allArticles[0].read).toBe(1);
      expect(afterBounded.allArticles[0].hidden).toBe(1);
      expect(afterBounded.inclusionCounts.read).toBe(21);
      expect(afterBounded.inclusionCounts.unread).toBe(19);
      expect(afterBounded.inclusionCounts.hiddenRead).toBe(6);

      // Re-opening an already read & hidden article does not double-count
      const afterRepeat = applyOptimisticDigestOpen(
        afterBounded,
        'art-a',
        true,
      );
      expect(afterRepeat.inclusionCounts.read).toBe(21);
      expect(afterRepeat.inclusionCounts.unread).toBe(19);
      expect(afterRepeat.inclusionCounts.hiddenRead).toBe(6);
    });

    it('falls back to EMPTY_DIGEST_INCLUSION_COUNTS when inclusionCounts is missing, preserves undefined briefing, and no-ops on missing article', () => {
      const storyA = makeArticle({ id: 'art-a', read: 0, saved: 0, hidden: 0 });
      const storyB = makeArticle({ id: 'art-b', read: 0, saved: 1, hidden: 0 });
      const withoutCounts = {
        ...makeDigest([storyA, storyB]),
        briefing: undefined,
        inclusionCounts: undefined,
      } as unknown as WeeklyDigestResult;

      expect(applyOptimisticDigestOpen(withoutCounts, 'missing', true)).toBe(
        withoutCounts,
      );

      const updated = applyOptimisticDigestOpen(withoutCounts, 'art-a', true);
      expect(updated.briefing).toBeUndefined();
      expect(updated.unreadArticles).toBe(1);
      expect(updated.savedArticles).toBe(1);
      expect(updated.inclusionCounts).toEqual({
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        read: 1,
        unread: 1,
        visibleUnread: 1,
        saved: 1,
        hiddenRead: 1,
      });
    });
  });
});
