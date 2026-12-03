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
      category: data.category ?? null,
      feedId: data.feedId ?? null,
      signature: data.signature ?? '',
      isHistorical: Boolean(data.isHistorical),
      aiEnabled: Boolean(data.aiEnabled),
      aiGenerated: Boolean(data.aiGenerated),
      synthesisStatus,
    };
  }
  return {
    ...data,
    themes,
    activeFeeds,
    category: data.category ?? null,
    feedId: data.feedId ?? null,
    signature: data.signature ?? '',
    isHistorical: Boolean(data.isHistorical),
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

export type CachedBriefingLookupQuery =
  | number
  | {
      days: number;
      category?: string | null;
      feedId?: string | null;
      signature?: string | null;
    };

export function findMatchingCachedBriefing<
  T extends { id?: string; payload: unknown },
>(
  cached: readonly T[],
  queryOrDays: CachedBriefingLookupQuery,
  options?: { allowCrossWindowFallback?: boolean },
): T | undefined {
  const query =
    typeof queryOrDays === 'number'
      ? {
          days: queryOrDays,
          category: null,
          feedId: null,
          signature: null,
        }
      : {
          days: queryOrDays.days,
          category: queryOrDays.category ?? null,
          feedId: queryOrDays.feedId ?? null,
          signature: queryOrDays.signature ?? null,
        };

  if (query.signature) {
    return cached.find((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      const payload = item.payload as Partial<WeeklyDigest>;
      return payload.signature === query.signature;
    });
  }

  const expectedId = query.category
    ? `briefing-cat-${query.category}-${query.days}`
    : query.feedId
      ? `briefing-feed-${query.feedId}-${query.days}`
      : `briefing-${query.days}`;

  const matchesScope = (item: T): boolean => {
    if (!item?.payload || typeof item.payload !== 'object') return false;
    const payload = item.payload as Partial<WeeklyDigest>;
    if (payload.isHistorical) return false;
    const payloadCategory = payload.category ?? null;
    const payloadFeedId = payload.feedId ?? null;
    return payloadCategory === query.category && payloadFeedId === query.feedId;
  };

  const matchesScopeAndWindow = (item: T): boolean => {
    if (!matchesScope(item)) return false;
    const payload = item.payload as Partial<WeeklyDigest>;
    return item.id === expectedId || payload.windowDays === query.days;
  };
  const getItemTimestamp = (item: T): number => {
    const record = item as { updatedAt?: unknown; generatedAt?: unknown };
    const payload = item.payload as Partial<WeeklyDigest> | undefined;
    if (
      typeof payload?.generatedAt === 'number' &&
      Number.isFinite(payload.generatedAt)
    ) {
      return payload.generatedAt;
    }
    if (
      typeof record.updatedAt === 'number' &&
      Number.isFinite(record.updatedAt)
    ) {
      return record.updatedAt;
    }
    return typeof record.generatedAt === 'number' &&
      Number.isFinite(record.generatedAt)
      ? record.generatedAt
      : 0;
  };
  const compareCandidates = (a: T, b: T): number => {
    const aPayload = a.payload as Partial<WeeklyDigest>;
    const bPayload = b.payload as Partial<WeeklyDigest>;
    const aFallback = inferDigestSynthesisStatus(aPayload) === 'fallback';
    const bFallback = inferDigestSynthesisStatus(bPayload) === 'fallback';
    if (aFallback !== bFallback) return Number(aFallback) - Number(bFallback);
    const timeDiff = getItemTimestamp(b) - getItemTimestamp(a);
    if (timeDiff !== 0) return timeDiff;
    const aUpdated = (a as { updatedAt?: unknown }).updatedAt;
    const bUpdated = (b as { updatedAt?: unknown }).updatedAt;
    if (
      typeof aUpdated === 'number' &&
      typeof bUpdated === 'number' &&
      bUpdated !== aUpdated
    ) {
      return bUpdated - aUpdated;
    }
    const aAi =
      aPayload.aiGenerated === true || aPayload.synthesisStatus === 'ai';
    const bAi =
      bPayload.aiGenerated === true || bPayload.synthesisStatus === 'ai';
    return Number(bAi) - Number(aAi);
  };

  const matchingWindow = cached
    .filter(matchesScopeAndWindow)
    .sort(compareCandidates);
  return (
    matchingWindow.find((item) => {
      const payload = item.payload as Partial<WeeklyDigest>;
      return inferDigestSynthesisStatus(payload) !== 'fallback';
    }) ??
    matchingWindow[0] ??
    (options?.allowCrossWindowFallback
      ? cached.filter(matchesScope).sort(compareCandidates)[0]
      : undefined)
  );
}

export type BriefingRequestTracker = {
  begin: (scopeKey: number | string) => {
    requestId: number;
    controller: AbortController;
    release: () => void;
  };
  isCurrent: (requestId: number) => boolean;
  abortAll: () => void;
};

/**
 * Tracks active `/digest` requests by query key (window + scope + signature):
 * - Immediately aborts stale fetches when the user changes windows/scopes or leaves `/digest`.
 * - Keeps same-query in-flight fetches alive during rapid Refresh/Retry clicks
 *   so matching requests coalesce onto the active server synthesis flight.
 */
export function createBriefingRequestTracker(): BriefingRequestTracker {
  let latestRequestId = 0;
  let activeScopeKey: string | null = null;
  const activeControllers = new Set<AbortController>();

  function abortAll(): void {
    for (const controller of activeControllers) {
      controller.abort();
    }
    activeControllers.clear();
    activeScopeKey = null;
  }

  return {
    begin(scopeKey: number | string) {
      const normalizedKey = String(scopeKey);
      if (activeScopeKey !== null && activeScopeKey !== normalizedKey) {
        abortAll();
      }
      activeScopeKey = normalizedKey;
      const requestId = ++latestRequestId;
      const controller = new AbortController();
      activeControllers.add(controller);
      return {
        requestId,
        controller,
        release: () => {
          activeControllers.delete(controller);
          if (activeControllers.size === 0) {
            activeScopeKey = null;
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
