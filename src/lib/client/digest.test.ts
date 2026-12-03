import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyDigest,
  type WeeklyDigestResult,
} from '#lib/digest-types.ts';
import {
  BRIEFING_CLIENT_TIMEOUT_MS,
  BRIEFING_SERVER_SYNTHESIS_TIMEOUT_MS,
  briefingFromLegacy,
  createBriefingRequestSignal,
  createBriefingRequestTracker,
  findMatchingCachedBriefing,
  normalizeBriefingHistory,
  normalizeBriefingThemes,
  selectCachedBriefingForWindow,
} from './digest';

describe('client digest helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows a 18-to-28-second synthesis budget above the 30-second server limit before timing out', async () => {
    vi.useFakeTimers();
    expect(BRIEFING_CLIENT_TIMEOUT_MS).toBeGreaterThan(
      BRIEFING_SERVER_SYNTHESIS_TIMEOUT_MS,
    );

    const controller = new AbortController();
    const { signal, cleanup } = createBriefingRequestSignal(controller.signal);

    await vi.advanceTimersByTimeAsync(28_000);
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(31_000 - 28_000);
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(BRIEFING_CLIENT_TIMEOUT_MS - 31_000);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error)?.name).toBe('TimeoutError');
    cleanup();
  });

  it('matches offline cached briefings strictly by selected day window and never falls back to mismatched windows', () => {
    const cachedSevenDay = {
      id: 'briefing-7-1000',
      generatedAt: 1000,
      payload: {
        ...createEmptyDigest(1000),
        windowDays: 7,
        headline: 'Seven day cached briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayHeuristic = {
      id: 'briefing-30-1500',
      generatedAt: 1500,
      payload: {
        ...createEmptyDigest(1500),
        windowDays: 30,
        totalArticles: 3,
        synthesisStatus: 'heuristic',
        headline: 'Thirty day heuristic briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayAi = {
      id: 'briefing-30-2000',
      generatedAt: 2000,
      payload: {
        ...createEmptyDigest(2000),
        windowDays: 30,
        totalArticles: 3,
        aiEnabled: true,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'Thirty day cached briefing',
      } satisfies WeeklyDigestResult,
    };

    // Failed 30-day load with only a 7-day offline cache entry must NOT return the 7-day entry
    expect(findMatchingCachedBriefing([cachedSevenDay], 30)).toBeUndefined();

    // Matching 30-day cache entry is returned when present, preferring AI synthesis over heuristic fallback
    expect(
      findMatchingCachedBriefing(
        [cachedSevenDay, cachedThirtyDayHeuristic],
        30,
      ),
    ).toBe(cachedThirtyDayHeuristic);
    expect(
      findMatchingCachedBriefing(
        [cachedSevenDay, cachedThirtyDayHeuristic, cachedThirtyDayAi],
        30,
      ),
    ).toBe(cachedThirtyDayAi);
  });

  it('keeps selected 30-day window and surfaces error when a 30-day load fails with only a 7-day offline cache', async () => {
    const tracker = createBriefingRequestTracker();
    let selectedDays = 30;
    let errorMessage = '';
    let usingCachedFallback = false;
    let digest = createEmptyDigest(1000);

    const cachedEntries = [
      {
        id: 'briefing-7-1000',
        generatedAt: 1000,
        payload: {
          ...createEmptyDigest(1000),
          windowDays: 7,
          headline: 'Seven day cached briefing',
        },
      },
    ];

    const requestedDays = selectedDays;
    const { requestId, controller, release } = tracker.begin(requestedDays);
    try {
      throw new Error('Failed to load the briefing.');
    } catch (err) {
      if (!controller.signal.aborted && tracker.isCurrent(requestId)) {
        const match = findMatchingCachedBriefing(cachedEntries, requestedDays);
        if (match) {
          digest = briefingFromLegacy(match.payload);
          selectedDays = requestedDays;
          usingCachedFallback = true;
        } else {
          selectedDays = requestedDays;
          errorMessage = (err as Error).message;
        }
      }
    } finally {
      release();
    }

    expect(selectedDays).toBe(30);
    expect(usingCachedFallback).toBe(false);
    expect(errorMessage).toBe('Failed to load the briefing.');
    expect(digest.headline).toBe('Calm Daily Briefing');
  });

  it('aborts stale fetches immediately on window switch or unmount while preserving same-window refresh flights', () => {
    const tracker = createBriefingRequestTracker();

    const firstSeven = tracker.begin(7);
    const secondSevenRefresh = tracker.begin(7);

    // Same-window refresh keeps first request controller un-aborted so server flight stays alive
    expect(firstSeven.controller.signal.aborted).toBe(false);
    expect(secondSevenRefresh.controller.signal.aborted).toBe(false);
    expect(tracker.isCurrent(firstSeven.requestId)).toBe(false);
    expect(tracker.isCurrent(secondSevenRefresh.requestId)).toBe(true);

    // Changing windows aborts all stale 7-day controllers immediately
    const thirtyDay = tracker.begin(30);
    expect(firstSeven.controller.signal.aborted).toBe(true);
    expect(secondSevenRefresh.controller.signal.aborted).toBe(true);
    expect(thirtyDay.controller.signal.aborted).toBe(false);
    expect(tracker.isCurrent(thirtyDay.requestId)).toBe(true);

    // Leaving /digest aborts active controllers immediately
    tracker.abortAll();
    expect(thirtyDay.controller.signal.aborted).toBe(true);
  });

  it('normalizes legacy cached activeFeeds entries with fallback feedIds and trimmed titles', () => {
    const legacy = {
      ...createEmptyDigest(1000),
      activeFeeds: [
        { feedId: 'feed-a', title: '  Engineering Blog  ', count: 2 },
        { feedId: '', title: 'Engineering Blog', count: 1 },
        { feedId: '   ', title: '   ', count: 1 },
      ],
    } as WeeklyDigestResult;

    const normalized = briefingFromLegacy(legacy);
    expect(normalized.activeFeeds).toEqual([
      { feedId: 'feed-a', title: 'Engineering Blog', count: 2 },
      { feedId: 'Engineering Blog-1', title: 'Engineering Blog', count: 1 },
      { feedId: '   -2', title: 'Unknown Feed', count: 1 },
    ]);
  });

  it('normalizes legacy payloads without briefing or inclusionCounts using cloned EMPTY_DIGEST_INCLUSION_COUNTS', () => {
    const rawLegacy = {
      ...createEmptyDigest(1000),
      briefing: undefined,
      inclusionCounts: undefined,
      totalArticles: 4,
      aiEnabled: false,
      aiGenerated: false,
      synthesisStatus: undefined,
    } as unknown as WeeklyDigestResult;
    const rawWithBriefingNoCounts = {
      ...createEmptyDigest(1000),
      inclusionCounts: undefined,
    } as unknown as WeeklyDigestResult;

    const first = briefingFromLegacy(rawLegacy);
    const second = briefingFromLegacy(rawLegacy);
    const withBriefing = briefingFromLegacy(rawWithBriefingNoCounts);

    expect(first.synthesisStatus).toBe('heuristic');
    expect(first.inclusionCounts.eligibleArticles).toBe(0);
    expect(first.deduplicatedArticles).toBe(4);
    expect(first.inclusionCounts).not.toBe(second.inclusionCounts);
    expect(withBriefing.inclusionCounts.eligibleArticles).toBe(0);
    expect(withBriefing.inclusionCounts).not.toBe(first.inclusionCounts);
  });

  it('merges duplicate themes case-insensitively, prunes empty history entries, and supports cross-window and scoped offline selection', () => {
    const mergedThemes = normalizeBriefingThemes([
      {
        name: 'Grid Storage',
        summary: '',
        articles: [
          {
            id: 'a1',
            feed_id: 'f1',
            feed_title: 'Feed 1',
            url: 'https://example.com/1',
            title: 'One',
            published_at: 1_000,
            fetched_at: 1_000,
            read: 0,
            saved: 0,
            hidden: 0,
          },
        ],
      },
      {
        name: '  grid   storage ',
        summary: 'Merged summary.',
        articles: [
          {
            id: 'a1',
            feed_id: 'f1',
            feed_title: 'Feed 1',
            url: 'https://example.com/1',
            title: 'One',
            published_at: 1_000,
            fetched_at: 1_000,
            read: 0,
            saved: 0,
            hidden: 0,
          },
          {
            id: 'a2',
            feed_id: 'f1',
            feed_title: 'Feed 1',
            url: 'https://example.com/2',
            title: 'Two',
            published_at: 1_000,
            fetched_at: 1_000,
            read: 0,
            saved: 0,
            hidden: 0,
          },
        ],
      },
    ]);
    expect(mergedThemes).toHaveLength(1);
    expect(mergedThemes[0]?.summary).toBe('Merged summary.');
    expect(mergedThemes[0]?.articles.map((a) => a.id)).toEqual(['a1', 'a2']);

    const history = normalizeBriefingHistory([
      {
        generatedAt: 2_000,
        windowDays: 1,
        headline: 'Zero Story Run',
        totalArticles: 0,
        deduplicatedArticles: 0,
        signature: 'sig-empty',
      },
      {
        generatedAt: 1_000,
        windowDays: 7,
        headline: 'A calm look at your reading',
        totalArticles: 4,
        deduplicatedArticles: 4,
        signature: 'sig-shared',
        source: 'fallback',
      },
      {
        generatedAt: 900,
        windowDays: 7,
        headline: 'AI Synthesized Headline',
        totalArticles: 4,
        deduplicatedArticles: 4,
        signature: 'sig-shared',
        source: 'ai',
      },
    ]);
    expect(history).toHaveLength(1);
    expect(history[0]?.headline).toBe('AI Synthesized Headline');

    const cachedSevenGlobal = {
      id: 'briefing-7',
      generatedAt: 1_000,
      payload: {
        ...createEmptyDigest(1_000),
        windowDays: 7,
        totalArticles: 5,
        aiEnabled: true,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'Global 7d AI',
      } satisfies WeeklyDigestResult,
    };
    const cachedSevenWork = {
      id: 'briefing-7:cat:Work',
      generatedAt: 1_500,
      payload: {
        ...createEmptyDigest(1_500),
        windowDays: 7,
        category: 'Work',
        totalArticles: 2,
        aiEnabled: false,
        aiGenerated: false,
        synthesisStatus: 'heuristic',
        headline: 'Work 7d Heuristic',
      } satisfies WeeklyDigestResult,
    };

    // Exact match for global 7d ignores Work-scoped 7d entry
    expect(
      selectCachedBriefingForWindow([cachedSevenWork, cachedSevenGlobal], 7),
    ).toEqual({
      entry: cachedSevenGlobal,
      exactWindow: true,
    });

    // Cross-window fallback for global 30d uses global 7d and marks exactWindow: false
    expect(
      selectCachedBriefingForWindow([cachedSevenWork, cachedSevenGlobal], 30),
    ).toEqual({
      entry: cachedSevenGlobal,
      exactWindow: false,
    });

    // Requesting an uncached feed scope does not leak global cache
    expect(
      selectCachedBriefingForWindow([cachedSevenWork, cachedSevenGlobal], 7, {
        feedId: 'feed-uncached',
      }),
    ).toBeUndefined();

    // Scoped request tracker aborts when switching category on the same 7-day window
    const tracker = createBriefingRequestTracker();
    const globalReq = tracker.begin('7||');
    expect(globalReq.controller.signal.aborted).toBe(false);
    const workReq = tracker.begin('7|Work|');
    expect(globalReq.controller.signal.aborted).toBe(true);
    expect(workReq.controller.signal.aborted).toBe(false);
  });
});
