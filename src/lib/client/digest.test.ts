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
  selectCachedBriefingForWindow,
} from './digest';

describe('client digest helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows an 18-to-28-second synthesis budget above the 30-second server limit before timing out', async () => {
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

  it('matches exact-window cached briefings by scope and prefers newer authoritative caches over transient fallbacks', () => {
    const cachedSevenDayGlobal = {
      id: 'briefing-7',
      generatedAt: 1000,
      payload: {
        ...createEmptyDigest(1000),
        windowDays: 7,
        totalArticles: 4,
        synthesisStatus: 'ai',
        aiEnabled: true,
        aiGenerated: true,
        headline: 'Seven day global briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedSevenDayWork = {
      id: 'briefing-cat-Work-7',
      generatedAt: 1200,
      payload: {
        ...createEmptyDigest(1200),
        windowDays: 7,
        totalArticles: 2,
        category: 'Work',
        synthesisStatus: 'heuristic',
        headline: 'Seven day Work briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayFallback = {
      id: 'briefing-30-fallback',
      generatedAt: 3000,
      payload: {
        ...createEmptyDigest(3000),
        windowDays: 30,
        totalArticles: 3,
        aiEnabled: true,
        aiGenerated: false,
        synthesisStatus: 'fallback',
        headline: 'Thirty day transient fallback',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayAi = {
      id: 'briefing-30',
      generatedAt: 2000,
      payload: {
        ...createEmptyDigest(2000),
        windowDays: 30,
        totalArticles: 3,
        aiEnabled: true,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'Thirty day AI briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayNewerHeuristic = {
      id: 'briefing-30-heuristic',
      generatedAt: 2500,
      payload: {
        ...createEmptyDigest(2500),
        windowDays: 30,
        totalArticles: 3,
        aiEnabled: false,
        aiGenerated: false,
        synthesisStatus: 'heuristic',
        headline: 'Thirty day newer heuristic briefing',
      } satisfies WeeklyDigestResult,
    };

    // Exact window lookup never matches a different window or scope
    expect(
      findMatchingCachedBriefing([cachedSevenDayGlobal], 30),
    ).toBeUndefined();
    expect(findMatchingCachedBriefing([cachedSevenDayWork], 7)).toBeUndefined();
    expect(
      findMatchingCachedBriefing(
        [cachedSevenDayGlobal, cachedSevenDayWork],
        7,
        {
          category: 'Work',
        },
      ),
    ).toBe(cachedSevenDayWork);

    // Authoritative AI beats newer transient fallback
    expect(
      findMatchingCachedBriefing(
        [cachedThirtyDayFallback, cachedThirtyDayAi],
        30,
      ),
    ).toBe(cachedThirtyDayAi);

    // Newer intentional heuristic (AI disabled) beats older AI
    expect(
      findMatchingCachedBriefing(
        [
          cachedThirtyDayFallback,
          cachedThirtyDayAi,
          cachedThirtyDayNewerHeuristic,
        ],
        30,
      ),
    ).toBe(cachedThirtyDayNewerHeuristic);

    // selectCachedBriefingForWindow falls back within the same scope and marks exactWindow: false,
    // while never leaking across scopes
    expect(
      selectCachedBriefingForWindow(
        [cachedSevenDayGlobal, cachedSevenDayWork],
        30,
      ),
    ).toEqual({
      entry: cachedSevenDayGlobal,
      exactWindow: false,
    });
    expect(
      selectCachedBriefingForWindow([cachedSevenDayGlobal], 30, {
        category: 'Work',
      }),
    ).toBeNull();
  });

  it('aborts stale fetches immediately on window or scope switch or unmount while preserving same-key refresh flights', () => {
    const tracker = createBriefingRequestTracker();

    const firstSeven = tracker.begin('7||');
    const secondSevenRefresh = tracker.begin('7||');

    // Same-key refresh keeps first request controller un-aborted so server flight stays alive
    expect(firstSeven.controller.signal.aborted).toBe(false);
    expect(secondSevenRefresh.controller.signal.aborted).toBe(false);
    expect(tracker.isCurrent(firstSeven.requestId)).toBe(false);
    expect(tracker.isCurrent(secondSevenRefresh.requestId)).toBe(true);

    // Changing windows or scopes aborts all stale controllers immediately
    const thirtyDay = tracker.begin('30||');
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
      {
        feedId: 'legacy-feed:1:Engineering Blog',
        title: 'Engineering Blog',
        count: 1,
      },
      { feedId: 'legacy-feed:2:Unknown Feed', title: 'Unknown Feed', count: 1 },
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
});
