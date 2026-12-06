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
  selectCachedBriefing,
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

  it('matches offline cached briefings strictly by selected day window and scope in findMatchingCachedBriefing', () => {
    const cachedSevenDay = {
      id: 'briefing-7',
      generatedAt: 1000,
      payload: {
        ...createEmptyDigest(1000),
        windowDays: 7,
        headline: 'Seven day cached briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayFallback = {
      id: 'briefing-30-fallback',
      generatedAt: 1500,
      payload: {
        ...createEmptyDigest(1500),
        windowDays: 30,
        totalArticles: 3,
        aiEnabled: true,
        aiGenerated: false,
        synthesisStatus: 'fallback',
        headline: 'Thirty day fallback briefing',
      } satisfies WeeklyDigestResult,
    };
    const cachedThirtyDayAi = {
      id: 'briefing-30-ai',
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
    const cachedThirtyDayWork = {
      id: 'briefing-cat-Work-30',
      generatedAt: 2500,
      payload: {
        ...createEmptyDigest(2500),
        windowDays: 30,
        category: 'Work',
        totalArticles: 2,
        synthesisStatus: 'heuristic',
        headline: 'Thirty day Work briefing',
      } satisfies WeeklyDigestResult,
    };

    expect(findMatchingCachedBriefing([cachedSevenDay], 30)).toBeUndefined();
    expect(
      findMatchingCachedBriefing(
        [cachedSevenDay, cachedThirtyDayFallback, cachedThirtyDayAi],
        30,
      ),
    ).toBe(cachedThirtyDayAi);
    expect(
      findMatchingCachedBriefing([cachedThirtyDayAi, cachedThirtyDayWork], 30, {
        category: 'Work',
      }),
    ).toBe(cachedThirtyDayWork);
    expect(
      findMatchingCachedBriefing([cachedThirtyDayAi], 30, { category: 'Work' }),
    ).toBeUndefined();
  });

  it('selects exact window first, cross-window same-scope fallback second, and isolates signatures and scopes in selectCachedBriefing', () => {
    const globalSeven = {
      id: 'briefing-7',
      generatedAt: 2_000,
      updatedAt: 2_000,
      payload: {
        ...createEmptyDigest(2_000),
        windowDays: 7,
        signature: 'sig-global-7',
        totalArticles: 5,
        synthesisStatus: 'ai',
        aiEnabled: true,
        aiGenerated: true,
        headline: 'Global 7d AI',
      } satisfies WeeklyDigestResult,
    };
    const workFourteen = {
      id: 'briefing-cat-Work-14',
      generatedAt: 3_000,
      updatedAt: 3_000,
      payload: {
        ...createEmptyDigest(3_000),
        windowDays: 14,
        category: 'Work',
        signature: 'sig-work-14',
        totalArticles: 4,
        synthesisStatus: 'heuristic',
        headline: 'Work 14d Heuristic',
      } satisfies WeeklyDigestResult,
    };

    // Exact window match for global 7d
    expect(selectCachedBriefing([globalSeven, workFourteen], { days: 7 })).toBe(
      globalSeven,
    );

    // Cross-window fallback within global scope (request 30d offline -> gets global 7d, NOT Work 14d)
    expect(
      selectCachedBriefing([globalSeven, workFourteen], { days: 30 }),
    ).toBe(globalSeven);

    // Scoped Work 7d offline falls back to Work 14d, never leaking global 7d
    expect(
      selectCachedBriefing([globalSeven, workFourteen], {
        days: 7,
        category: 'Work',
      }),
    ).toBe(workFourteen);

    // Uncached feed scope does not leak global or category caches
    expect(
      selectCachedBriefing([globalSeven, workFourteen], {
        days: 7,
        feedId: 'feed-uncached',
      }),
    ).toBeUndefined();

    // Signature query matches only exact signature and returns undefined when absent
    expect(
      selectCachedBriefing([globalSeven, workFourteen], {
        days: 7,
        signature: 'sig-work-14',
      }),
    ).toBe(workFourteen);
    expect(
      selectCachedBriefing([globalSeven, workFourteen], {
        days: 7,
        signature: 'sig-expired-missing',
      }),
    ).toBeUndefined();

    // Historical snapshots are excluded from live window/fallback selection unless explicitly requested by signature
    const historicalSeven = {
      id: 'briefing-snap-sig-old-7',
      generatedAt: 9_000,
      updatedAt: 9_000,
      payload: {
        ...createEmptyDigest(9_000),
        windowDays: 7,
        signature: 'sig-old-7',
        isHistorical: true,
        totalArticles: 8,
        synthesisStatus: 'ai',
        aiEnabled: true,
        aiGenerated: true,
        headline: 'Historical 7d Snapshot',
      } satisfies WeeklyDigestResult,
    };
    expect(findMatchingCachedBriefing([historicalSeven], 7)).toBeUndefined();
    expect(
      selectCachedBriefing([historicalSeven, globalSeven], { days: 7 }),
    ).toBe(globalSeven);
    expect(
      selectCachedBriefing([historicalSeven, globalSeven], {
        days: 7,
        signature: 'sig-old-7',
      }),
    ).toBe(historicalSeven);
  });

  it('aborts stale fetches immediately on window/scope/signature switch or unmount while preserving same-query refresh flights', () => {
    const tracker = createBriefingRequestTracker();

    const firstSeven = tracker.begin('7|||');
    const secondSevenRefresh = tracker.begin('7|||');

    expect(firstSeven.controller.signal.aborted).toBe(false);
    expect(secondSevenRefresh.controller.signal.aborted).toBe(false);
    expect(tracker.isCurrent(firstSeven.requestId)).toBe(false);
    expect(tracker.isCurrent(secondSevenRefresh.requestId)).toBe(true);

    // Switching scope or window aborts all stale controllers immediately
    const scopedWork = tracker.begin('7|Work||');
    expect(firstSeven.controller.signal.aborted).toBe(true);
    expect(secondSevenRefresh.controller.signal.aborted).toBe(true);
    expect(scopedWork.controller.signal.aborted).toBe(false);
    expect(tracker.isCurrent(scopedWork.requestId)).toBe(true);

    tracker.abortAll();
    expect(scopedWork.controller.signal.aborted).toBe(true);
    expect(tracker.isCurrent(scopedWork.requestId)).toBe(false);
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
});
