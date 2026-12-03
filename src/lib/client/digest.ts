import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  inferDigestSynthesisStatus,
  type DigestArticle,
  type DigestHistoryEntry,
  type WeeklyDigestResult as WeeklyDigest,
  type WeeklyDigestTheme as DigestTheme,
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

function normalizeThemes(themes: DigestTheme[] | undefined): DigestTheme[] {
  if (!Array.isArray(themes)) return [];
  const byKey: Record<string, DigestTheme> = Object.create(null);
  const orderedKeys: string[] = [];
  for (const theme of themes) {
    if (!theme?.name) continue;
    const key = theme.name.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!key) continue;
    const articles = Array.isArray(theme.articles) ? theme.articles : [];
    const existing = byKey[key];
    if (existing) {
      if (!existing.summary && theme.summary) {
        existing.summary = theme.summary;
      }
      const seenIds: Record<string, true> = Object.create(null);
      for (const item of existing.articles) {
        if (item?.id) seenIds[item.id] = true;
      }
      for (const item of articles) {
        if (!item?.id || seenIds[item.id]) continue;
        seenIds[item.id] = true;
        existing.articles.push(item);
      }
    } else {
      const deduped: DigestArticle[] = [];
      const seenIds: Record<string, true> = Object.create(null);
      for (const item of articles) {
        if (!item?.id || seenIds[item.id]) continue;
        seenIds[item.id] = true;
        deduped.push(item);
      }
      byKey[key] = {
        name: theme.name,
        summary: theme.summary || '',
        articles: deduped,
      };
      orderedKeys.push(key);
    }
  }
  return orderedKeys.map((key) => byKey[key]);
}

function normalizeHistory(
  history: DigestHistoryEntry[] | undefined,
): DigestHistoryEntry[] {
  if (!Array.isArray(history)) return [];
  const seen: Record<string, true> = Object.create(null);
  const result: DigestHistoryEntry[] = [];
  for (const entry of history) {
    if (!entry || !entry.generatedAt) continue;
    const rawSig =
      typeof entry.signature === 'string' ? entry.signature.trim() : '';
    const signature =
      rawSig ||
      `legacy-${entry.generatedAt}-${entry.windowDays}-${entry.totalArticles}-${entry.headline}`;
    if (seen[signature]) continue;
    seen[signature] = true;
    result.push({
      ...entry,
      signature,
    });
  }
  return result;
}

export function briefingFromLegacy(data: WeeklyDigest): WeeklyDigest {
  const themes = normalizeThemes(data.themes);
  const history = normalizeHistory(data.history);
  const seenFeedIds: Record<string, true> = Object.create(null);
  const activeFeeds = (
    Array.isArray(data.activeFeeds) ? data.activeFeeds : []
  ).map((feed, index) => {
    const title = formatFeedTitle(feed.title, 'Unknown Feed');
    const rawId =
      typeof feed.feedId === 'string' && feed.feedId.trim().length > 0
        ? feed.feedId.trim()
        : `legacy-feed:${index}:${title}`;
    const feedId = seenFeedIds[rawId] ? `${rawId}:${index}` : rawId;
    seenFeedIds[feedId] = true;
    return {
      ...feed,
      title,
      feedId,
    };
  });
  const synthesisStatus = inferDigestSynthesisStatus(data);
  const inclusionCounts = data.inclusionCounts
    ? {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        ...data.inclusionCounts,
      }
    : { ...EMPTY_DIGEST_INCLUSION_COUNTS };
  if (data.briefing) {
    return {
      ...data,
      themes,
      history,
      activeFeeds,
      inclusionCounts,
      aiEnabled: Boolean(data.aiEnabled),
      aiGenerated: Boolean(data.aiGenerated),
      synthesisStatus,
    };
  }
  return {
    ...data,
    themes,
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
    history,
    deduplicatedArticles: data.deduplicatedArticles || data.totalArticles,
  };
}

export function findMatchingCachedBriefing<
  T extends { id?: string; payload: unknown },
>(
  cached: readonly T[],
  selectedDays: number,
  options?: { allowCrossWindowFallback?: boolean },
): T | undefined {
  const matchesWindow = (item: T): boolean => {
    if (!item?.payload || typeof item.payload !== 'object') return false;
    const payload = item.payload as Partial<WeeklyDigest>;
    return (
      item.id === `briefing-${selectedDays}` ||
      payload.windowDays === selectedDays
    );
  };
  const matchingWindow = cached.filter(matchesWindow);
  return (
    matchingWindow.find((item) => {
      const payload = item.payload as Partial<WeeklyDigest>;
      return payload.aiGenerated === true || payload.synthesisStatus === 'ai';
    }) ??
    matchingWindow[0] ??
    (options?.allowCrossWindowFallback ? cached[0] : undefined)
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
