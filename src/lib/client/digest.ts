import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  inferDigestSynthesisStatus,
  type WeeklyDigestResult as WeeklyDigest,
} from '#lib/digest-types.ts';

/**
 * Upstream AI synthesis in `src/lib/server/ai/client.ts` enforces a 30-second
 * timeout. Give the client 45 seconds so 15–30s completions and >30s
 * server-side deterministic fallbacks both settle cleanly before any
 * client-side timeout fires.
 */
export const BRIEFING_SERVER_SYNTHESIS_TIMEOUT_MS = 30_000;
export const BRIEFING_CLIENT_TIMEOUT_MS = 45_000;

export function createBriefingRequestSignal(
  controllerSignal: AbortSignal,
  timeoutMs = BRIEFING_CLIENT_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void } {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(
      new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      ),
    );
  }, timeoutMs);

  const signal = AbortSignal.any([controllerSignal, timeoutController.signal]);

  return {
    signal,
    cleanup: () => clearTimeout(timer),
  };
}

export function formatFeedTitle(
  value: string | null | undefined,
  fallback = 'Unknown feed',
): string {
  return value?.trim() || fallback;
}

export function briefingFromLegacy(data: WeeklyDigest): WeeklyDigest {
  const activeFeeds = (data.activeFeeds || []).map((feed, index) => ({
    ...feed,
    title: formatFeedTitle(feed.title, 'Unknown Feed'),
    feedId:
      typeof feed.feedId === 'string' && feed.feedId.trim().length > 0
        ? feed.feedId
        : `${feed.title}-${index}`,
  }));
  const synthesisStatus = inferDigestSynthesisStatus(data);
  const inclusionCounts = data.inclusionCounts
    ? { ...data.inclusionCounts }
    : { ...EMPTY_DIGEST_INCLUSION_COUNTS };
  if (data.briefing) {
    return {
      ...data,
      activeFeeds,
      inclusionCounts,
      aiEnabled: Boolean(data.aiEnabled),
      aiGenerated: Boolean(data.aiGenerated),
      synthesisStatus,
    };
  }
  return {
    ...data,
    activeFeeds,
    aiEnabled: Boolean(data.aiEnabled),
    aiGenerated: Boolean(data.aiGenerated),
    synthesisStatus,
    briefing: {
      headline: data.headline,
      summary: data.summary,
      topSignal: data.topStories || [],
      worthYourTime: data.missedStories || [],
      whatChanged: [],
      uncertainty: [],
    },
    inclusionCounts,
    allArticles: data.allArticles || [],
    history: data.history || [],
    deduplicatedArticles: data.deduplicatedArticles || data.totalArticles,
  };
}

export function findMatchingCachedBriefing<T extends { payload: unknown }>(
  cached: readonly T[],
  selectedDays: number,
): T | undefined {
  return (
    cached.find((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      const payload = item.payload as Partial<WeeklyDigest>;
      return (
        payload.windowDays === selectedDays &&
        (payload.aiGenerated === true || payload.synthesisStatus === 'ai')
      );
    }) ??
    cached.find((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      const payload = item.payload as Partial<WeeklyDigest>;
      return payload.windowDays === selectedDays;
    })
  );
}

export type BriefingRequestTracker = {
  begin: (windowDays: number) => {
    requestId: number;
    controller: AbortController;
    release: () => void;
  };
  isCurrent: (requestId: number) => boolean;
  abortAll: () => void;
};

/**
 * Tracks active `/digest` requests by day window:
 * - Immediately aborts stale fetches when the user changes windows or leaves `/digest`.
 * - Keeps same-window in-flight fetches alive during rapid Refresh/Retry clicks
 *   so matching requests coalesce onto the active server synthesis flight.
 */
export function createBriefingRequestTracker(): BriefingRequestTracker {
  let latestRequestId = 0;
  let activeWindowDays: number | null = null;
  const activeControllers = new Set<AbortController>();

  function abortAll(): void {
    for (const controller of activeControllers) {
      controller.abort();
    }
    activeControllers.clear();
    activeWindowDays = null;
  }

  return {
    begin(windowDays: number) {
      if (activeWindowDays !== null && activeWindowDays !== windowDays) {
        abortAll();
      }
      activeWindowDays = windowDays;
      const requestId = ++latestRequestId;
      const controller = new AbortController();
      activeControllers.add(controller);
      return {
        requestId,
        controller,
        release: () => {
          activeControllers.delete(controller);
          if (activeControllers.size === 0) {
            activeWindowDays = null;
          }
        },
      };
    },
    isCurrent(requestId: number) {
      return requestId === latestRequestId;
    },
    abortAll,
  };
}
