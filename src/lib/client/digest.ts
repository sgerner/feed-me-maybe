import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  inferDigestSynthesisStatus,
  type DigestArticle,
  type DigestHistoryEntry,
  type WeeklyDigestResult as WeeklyDigest,
  type WeeklyDigestTheme as DigestTheme,
} from '#lib/digest-types.ts';
import type { CachedDigest } from '#lib/offline/index.ts';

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

export function normalizeThemes(
  themes: DigestTheme[] | undefined,
): DigestTheme[] {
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

export function normalizeHistory(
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
        : `${feed.title}-${index}`;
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
    ? { ...data.inclusionCounts }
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

export function isAuthoritativeBriefingPayload(
  payload: Partial<WeeklyDigest> | null | undefined,
): boolean {
  if (!payload) return false;
  const status = inferDigestSynthesisStatus(payload);
  return status === 'ai' || status === 'heuristic';
}

export function getCachedDigestTimestamp(
  item: Pick<CachedDigest, 'payload' | 'generatedAt' | 'updatedAt'>,
): number {
  const payload = item.payload as Partial<WeeklyDigest> | null | undefined;
  if (
    typeof payload?.generatedAt === 'number' &&
    Number.isFinite(payload.generatedAt)
  ) {
    return payload.generatedAt;
  }
  if (
    typeof item.generatedAt === 'number' &&
    Number.isFinite(item.generatedAt)
  ) {
    return item.generatedAt;
  }
  return item.updatedAt || 0;
}

export function compareCachedBriefings<
  T extends Pick<CachedDigest, 'payload' | 'generatedAt' | 'updatedAt'>,
>(a: T, b: T): number {
  const payloadA = a.payload as Partial<WeeklyDigest> | null | undefined;
  const payloadB = b.payload as Partial<WeeklyDigest> | null | undefined;
  const authDiff =
    Number(isAuthoritativeBriefingPayload(payloadB)) -
    Number(isAuthoritativeBriefingPayload(payloadA));
  if (authDiff !== 0) return authDiff;
  return (
    getCachedDigestTimestamp(b) - getCachedDigestTimestamp(a) ||
    (b.updatedAt || 0) - (a.updatedAt || 0)
  );
}

export function findMatchingCachedBriefing<T extends { payload: unknown }>(
  cached: readonly T[],
  selectedDays: number,
  scope?: { category?: string | null; feedId?: string | null },
): T | undefined {
  const expectedCategory = scope?.category ?? null;
  const expectedFeedId = scope?.feedId ?? null;
  const matchesScope = (payload: Partial<WeeklyDigest>): boolean =>
    !payload.isHistorical &&
    payload.windowDays === selectedDays &&
    (payload.category ?? null) === expectedCategory &&
    (payload.feedId ?? null) === expectedFeedId;

  return (
    cached.find((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      const payload = item.payload as Partial<WeeklyDigest>;
      return (
        matchesScope(payload) &&
        inferDigestSynthesisStatus(payload) !== 'fallback'
      );
    }) ??
    cached.find((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      const payload = item.payload as Partial<WeeklyDigest>;
      return matchesScope(payload);
    })
  );
}

export function selectCachedBriefing<
  T extends Pick<CachedDigest, 'payload' | 'generatedAt' | 'updatedAt'>,
>(
  cached: readonly T[],
  query: {
    days: number;
    category?: string | null;
    feedId?: string | null;
    signature?: string | null;
  },
): T | undefined {
  if (query.signature) {
    return cached
      .filter((item) => {
        const payload = item?.payload as Partial<WeeklyDigest> | null;
        return Boolean(payload && payload.signature === query.signature);
      })
      .sort(compareCachedBriefings)[0];
  }

  const expectedCategory = query.category ?? null;
  const expectedFeedId = query.feedId ?? null;
  const sameScope = cached.filter((item) => {
    const payload = item?.payload as Partial<WeeklyDigest> | null;
    if (!payload || typeof payload !== 'object' || payload.isHistorical) {
      return false;
    }
    return (
      (payload.category ?? null) === expectedCategory &&
      (payload.feedId ?? null) === expectedFeedId
    );
  });

  const matchingWindow = sameScope
    .filter((item) => {
      const payload = item.payload as Partial<WeeklyDigest> | null;
      return payload?.windowDays === query.days;
    })
    .sort(compareCachedBriefings);
  if (matchingWindow.length > 0) return matchingWindow[0];

  if (sameScope.length > 0) {
    return [...sameScope].sort(compareCachedBriefings)[0];
  }

  return undefined;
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
 * Tracks active `/digest` requests by query key (or day window):
 * - Immediately aborts stale fetches when the user changes windows/scopes/snapshots or leaves `/digest`.
 * - Keeps identical-query in-flight fetches alive during rapid Refresh/Retry clicks
 *   so matching requests coalesce onto the active server synthesis flight.
 */
export function createBriefingRequestTracker(): BriefingRequestTracker {
  let latestRequestId = 0;
  let activeKey: string | null = null;
  const activeControllers = new Set<AbortController>();

  function abortAll(): void {
    latestRequestId += 1;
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
