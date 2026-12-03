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

export function normalizeBriefingThemes(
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

function isPreferredHistoryEntry(entry: DigestHistoryEntry): boolean {
  if (entry.source === 'ai') return true;
  if (entry.source === 'fallback' || entry.source === 'empty') return false;
  return Boolean(
    entry.headline && entry.headline !== 'A calm look at your reading',
  );
}

export function normalizeBriefingHistory(
  history: DigestHistoryEntry[] | undefined,
): DigestHistoryEntry[] {
  if (!Array.isArray(history)) return [];
  const seenIndex: Record<string, number> = Object.create(null);
  const result: DigestHistoryEntry[] = [];
  for (const entry of history) {
    if (!entry || !entry.generatedAt) continue;
    if (typeof entry.totalArticles === 'number' && entry.totalArticles <= 0) {
      continue;
    }
    const rawSig =
      typeof entry.signature === 'string' ? entry.signature.trim() : '';
    const signature =
      rawSig ||
      `legacy-${entry.generatedAt}-${entry.windowDays}-${entry.totalArticles}-${entry.headline}`;
    const normalized: DigestHistoryEntry = {
      ...entry,
      category: entry.category ?? null,
      feedId: entry.feedId ?? null,
      feedTitle: entry.feedTitle ?? null,
      signature,
    };
    const existingIndex = seenIndex[signature];
    if (existingIndex !== undefined) {
      if (
        !isPreferredHistoryEntry(result[existingIndex]) &&
        isPreferredHistoryEntry(normalized)
      ) {
        result[existingIndex] = normalized;
      }
      continue;
    }
    seenIndex[signature] = result.length;
    result.push(normalized);
  }
  return result;
}

export function briefingFromLegacy(data: WeeklyDigest): WeeklyDigest {
  const themes = normalizeBriefingThemes(data.themes);
  const history = normalizeBriefingHistory(data.history);
  const seenFeedIds: Record<string, true> = Object.create(null);
  const activeFeeds = (
    Array.isArray(data.activeFeeds) ? data.activeFeeds : []
  ).map((feed, index) => {
    const title = formatFeedTitle(feed.title, 'Unknown Feed');
    const rawId =
      typeof feed.feedId === 'string' && feed.feedId.trim().length > 0
        ? feed.feedId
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
      category: data.category ?? null,
      feedId: data.feedId ?? null,
      signature: data.signature ?? '',
      isHistorical: Boolean(data.isHistorical),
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
    category: data.category ?? null,
    feedId: data.feedId ?? null,
    signature: data.signature ?? '',
    isHistorical: Boolean(data.isHistorical),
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

export type BriefingScopeFilter = {
  category?: string | null;
  feedId?: string | null;
};

function matchesBriefingScope(
  payload: Partial<WeeklyDigest>,
  scope?: BriefingScopeFilter,
): boolean {
  const expectedCategory = scope?.category?.trim() || '';
  const expectedFeedId = scope?.feedId?.trim() || '';
  const actualCategory =
    typeof payload.category === 'string' ? payload.category.trim() : '';
  const actualFeedId =
    typeof payload.feedId === 'string' ? payload.feedId.trim() : '';
  if (expectedCategory) return actualCategory === expectedCategory;
  if (expectedFeedId) return actualFeedId === expectedFeedId;
  return !actualCategory && !actualFeedId;
}

function isAuthoritativeBriefingPayload(
  payload: Partial<WeeklyDigest>,
): boolean {
  const status = inferDigestSynthesisStatus(payload);
  return status === 'ai' || status === 'heuristic';
}

function getCachedBriefingTimestamp(item: {
  generatedAt?: number | null;
  updatedAt?: number | null;
  payload: unknown;
}): number {
  const payload =
    item.payload && typeof item.payload === 'object'
      ? (item.payload as Partial<WeeklyDigest>)
      : undefined;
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
  return typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
    ? item.updatedAt
    : 0;
}

function compareCachedBriefings<
  T extends {
    id?: string;
    generatedAt?: number | null;
    updatedAt?: number | null;
    payload: unknown;
  },
>(a: T, b: T): number {
  const payloadA = a.payload as Partial<WeeklyDigest>;
  const payloadB = b.payload as Partial<WeeklyDigest>;
  const authDiff =
    Number(isAuthoritativeBriefingPayload(payloadB)) -
    Number(isAuthoritativeBriefingPayload(payloadA));
  if (authDiff !== 0) return authDiff;
  const tsDiff =
    getCachedBriefingTimestamp(b) - getCachedBriefingTimestamp(a) ||
    (b.updatedAt || 0) - (a.updatedAt || 0);
  if (tsDiff !== 0) return tsDiff;
  return (
    Number(payloadB.aiGenerated === true || payloadB.synthesisStatus === 'ai') -
    Number(payloadA.aiGenerated === true || payloadA.synthesisStatus === 'ai')
  );
}

export function findMatchingCachedBriefing<
  T extends {
    id?: string;
    generatedAt?: number | null;
    updatedAt?: number | null;
    payload: unknown;
  },
>(
  cached: readonly T[],
  selectedDays: number,
  scope?: BriefingScopeFilter,
): T | undefined {
  const matching = cached
    .filter((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      const payload = item.payload as Partial<WeeklyDigest>;
      if (!matchesBriefingScope(payload, scope)) return false;
      return (
        payload.windowDays === selectedDays ||
        (!scope?.category &&
          !scope?.feedId &&
          item.id === `briefing-${selectedDays}`)
      );
    })
    .sort(compareCachedBriefings);
  return matching[0];
}

export function selectCachedBriefingForWindow<
  T extends {
    id?: string;
    generatedAt?: number | null;
    updatedAt?: number | null;
    payload: unknown;
  },
>(
  cached: readonly T[],
  selectedDays: number,
  scope?: BriefingScopeFilter,
): { entry: T; exactWindow: boolean } | undefined {
  const exact = findMatchingCachedBriefing(cached, selectedDays, scope);
  if (exact) {
    return { entry: exact, exactWindow: true };
  }
  const sameScope = cached
    .filter((item) => {
      if (!item?.payload || typeof item.payload !== 'object') return false;
      return matchesBriefingScope(item.payload as Partial<WeeklyDigest>, scope);
    })
    .sort(compareCachedBriefings);
  const fallback = sameScope[0];
  return fallback ? { entry: fallback, exactWindow: false } : undefined;
}

export type BriefingRequestTracker = {
  begin: (windowOrKey: number | string) => {
    requestId: number;
    controller: AbortController;
    release: () => void;
  };
  isCurrent: (requestId: number) => boolean;
  abortAll: () => void;
};

/**
 * Tracks active `/digest` requests by window/scope key:
 * - Immediately aborts stale fetches when the user changes windows, scopes, or leaves `/digest`.
 * - Keeps same-window in-flight fetches alive during rapid Refresh/Retry clicks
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
    begin(windowOrKey: number | string) {
      const normalizedKey = String(windowOrKey);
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
