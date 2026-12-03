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
  const activeFeeds = (data.activeFeeds || []).map((feed, index) => {
    const title = formatFeedTitle(feed.title, 'Unknown Feed');
    return {
      ...feed,
      title,
      feedId:
        typeof feed.feedId === 'string' && feed.feedId.trim().length > 0
          ? feed.feedId
          : `legacy-feed:${index}:${title}`,
    };
  });
  const synthesisStatus = inferDigestSynthesisStatus(data);
  const inclusionCounts = data.inclusionCounts
    ? { ...EMPTY_DIGEST_INCLUSION_COUNTS, ...data.inclusionCounts }
    : { ...EMPTY_DIGEST_INCLUSION_COUNTS };
  const base = {
    ...data,
    activeFeeds,
    inclusionCounts,
    aiEnabled: Boolean(data.aiEnabled),
    aiGenerated: Boolean(data.aiGenerated),
    synthesisStatus,
    themes: Array.isArray(data.themes) ? data.themes : [],
    takeaways: Array.isArray(data.takeaways) ? data.takeaways : [],
    topStories: Array.isArray(data.topStories) ? data.topStories : [],
    missedStories: Array.isArray(data.missedStories) ? data.missedStories : [],
    allArticles: Array.isArray(data.allArticles) ? data.allArticles : [],
    history: Array.isArray(data.history) ? data.history : [],
    deduplicatedArticles:
      typeof data.deduplicatedArticles === 'number' &&
      (data.deduplicatedArticles > 0 || Boolean(data.inclusionCounts))
        ? data.deduplicatedArticles
        : (data.totalArticles ?? 0),
    category: data.category ?? null,
    feedId: data.feedId ?? null,
    signature: typeof data.signature === 'string' ? data.signature : '',
    isHistorical: Boolean(data.isHistorical),
  };

  if (data.briefing) {
    return {
      ...base,
      briefing: {
        headline: data.briefing.headline || data.headline,
        summary: data.briefing.summary || data.summary,
        topSignal: Array.isArray(data.briefing.topSignal)
          ? data.briefing.topSignal
          : base.topStories,
        worthYourTime: Array.isArray(data.briefing.worthYourTime)
          ? data.briefing.worthYourTime
          : base.missedStories,
        whatChanged: Array.isArray(data.briefing.whatChanged)
          ? data.briefing.whatChanged
          : [],
        uncertainty: Array.isArray(data.briefing.uncertainty)
          ? data.briefing.uncertainty
          : [],
      },
    };
  }

  return {
    ...base,
    briefing: {
      headline: data.headline,
      summary: data.summary,
      topSignal: base.topStories,
      worthYourTime: base.missedStories,
      whatChanged: [],
      uncertainty: [],
    },
  };
}

export function isAuthoritativeBriefingPayload(
  payload: Partial<WeeklyDigest> | null | undefined,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const status = inferDigestSynthesisStatus(payload);
  return status === 'ai' || status === 'heuristic';
}

export type BriefingScopeFilter = {
  category?: string | null;
  feedId?: string | null;
};

function matchesBriefingScope(
  payload: Partial<WeeklyDigest>,
  scope?: BriefingScopeFilter,
): boolean {
  const targetCategory = scope?.category?.trim() || null;
  const targetFeedId = scope?.feedId?.trim() || null;
  const payloadCategory =
    typeof payload.category === 'string' && payload.category.trim()
      ? payload.category.trim()
      : null;
  const payloadFeedId =
    typeof payload.feedId === 'string' && payload.feedId.trim()
      ? payload.feedId.trim()
      : null;
  return (
    payloadCategory === targetCategory &&
    payloadFeedId === targetFeedId &&
    !payload.isHistorical
  );
}

export type CachedBriefingCandidate = {
  payload: unknown;
  generatedAt?: number | null;
  updatedAt?: number | null;
};

export function compareCachedBriefings<T extends CachedBriefingCandidate>(
  left: T,
  right: T,
): number {
  const leftPayload =
    left?.payload && typeof left.payload === 'object'
      ? (left.payload as Partial<WeeklyDigest>)
      : null;
  const rightPayload =
    right?.payload && typeof right.payload === 'object'
      ? (right.payload as Partial<WeeklyDigest>)
      : null;

  const authDiff =
    Number(isAuthoritativeBriefingPayload(rightPayload)) -
    Number(isAuthoritativeBriefingPayload(leftPayload));
  if (authDiff !== 0) return authDiff;

  const leftGeneratedAt = Number(
    leftPayload?.generatedAt ?? left?.generatedAt ?? 0,
  );
  const rightGeneratedAt = Number(
    rightPayload?.generatedAt ?? right?.generatedAt ?? 0,
  );
  if (rightGeneratedAt !== leftGeneratedAt) {
    return rightGeneratedAt - leftGeneratedAt;
  }

  const leftStatus = leftPayload
    ? inferDigestSynthesisStatus(leftPayload)
    : 'empty';
  const rightStatus = rightPayload
    ? inferDigestSynthesisStatus(rightPayload)
    : 'empty';
  const aiDiff = Number(rightStatus === 'ai') - Number(leftStatus === 'ai');
  if (aiDiff !== 0) return aiDiff;

  return Number(right?.updatedAt ?? 0) - Number(left?.updatedAt ?? 0);
}

export function findMatchingCachedBriefing<T extends CachedBriefingCandidate>(
  cached: readonly T[],
  selectedDays: number,
  scope?: BriefingScopeFilter,
): T | undefined {
  const matches = cached.filter((item) => {
    if (
      !item?.payload ||
      typeof item.payload !== 'object' ||
      Array.isArray(item.payload)
    ) {
      return false;
    }
    const payload = item.payload as Partial<WeeklyDigest>;
    return (
      payload.windowDays === selectedDays &&
      matchesBriefingScope(payload, scope) &&
      inferDigestSynthesisStatus(payload) !== 'empty'
    );
  });
  return [...matches].sort(compareCachedBriefings)[0];
}

export function selectCachedBriefingForWindow<
  T extends CachedBriefingCandidate,
>(
  cached: readonly T[],
  selectedDays: number,
  scope?: BriefingScopeFilter,
): { entry: T; exactWindow: boolean } | null {
  const exact = findMatchingCachedBriefing(cached, selectedDays, scope);
  if (exact) {
    return { entry: exact, exactWindow: true };
  }

  const sameScopeCandidates = cached.filter((item) => {
    if (
      !item?.payload ||
      typeof item.payload !== 'object' ||
      Array.isArray(item.payload)
    ) {
      return false;
    }
    const payload = item.payload as Partial<WeeklyDigest>;
    return (
      matchesBriefingScope(payload, scope) &&
      inferDigestSynthesisStatus(payload) !== 'empty'
    );
  });
  const bestCandidate = [...sameScopeCandidates].sort(
    compareCachedBriefings,
  )[0];
  return bestCandidate ? { entry: bestCandidate, exactWindow: false } : null;
}

export type BriefingRequestKey = number | string;

export type BriefingRequestTracker = {
  begin: (key: BriefingRequestKey) => {
    requestId: number;
    controller: AbortController;
    release: () => void;
  };
  isCurrent: (requestId: number) => boolean;
  abortAll: () => void;
};

/**
 * Tracks active `/digest` requests by target key (window + scope/snapshot):
 * - Immediately aborts stale fetches when the user changes windows/scopes or leaves `/digest`.
 * - Keeps same-key in-flight fetches alive during rapid Refresh/Retry clicks
 *   so matching requests coalesce onto the active server synthesis flight.
 */
export function createBriefingRequestTracker(): BriefingRequestTracker {
  let latestRequestId = 0;
  let activeKey: string | null = null;
  const activeControllers = new Set<AbortController>();

  function abortAll(): void {
    for (const controller of activeControllers) {
      controller.abort();
    }
    activeControllers.clear();
    activeKey = null;
  }

  return {
    begin(key: BriefingRequestKey) {
      const normalizedKey = String(key);
      if (activeKey !== null && activeKey !== normalizedKey) {
        abortAll();
      }
      activeKey = normalizedKey;
      const requestId = ++latestRequestId;
      const controller = new AbortController();
      activeControllers.add(controller);
      return {
        requestId,
        controller,
        release: () => {
          activeControllers.delete(controller);
          if (activeControllers.size === 0) {
            activeKey = null;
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
