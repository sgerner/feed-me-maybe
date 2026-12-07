export type LiveArticleCandidate = {
  id: string;
  fetched_at?: number | null;
};

export type LiveArticleStateUpdate = {
  id: string;
  read?: boolean | number | null;
  read_at?: number | null;
  saved?: boolean | number | null;
  hidden?: boolean | number | null;
  hide_on_open?: boolean | number | null;
  hide_reason?: string | null;
  thumbs_up?: boolean | number | null;
  boosted?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
};

const TRIAGE_BOOLEAN_KEYS = [
  'read',
  'saved',
  'hidden',
  'hide_on_open',
  'thumbs_up',
  'boosted',
  'thumbs_down',
  'rejected',
] as const;

function syncArticleTriageState<T extends LiveArticleCandidate>(
  existing: T,
  update: LiveArticleStateUpdate,
): T {
  const record = existing as Record<string, unknown>;
  let nextRecord: Record<string, unknown> | null = null;

  for (const key of TRIAGE_BOOLEAN_KEYS) {
    const incomingVal = update[key];
    if (incomingVal === undefined) continue;
    const prevVal = record[key];
    const prevBool = Boolean(prevVal);
    const nextBool = Boolean(incomingVal);
    if (prevBool === nextBool) continue;

    if (!nextRecord) nextRecord = { ...record };
    nextRecord[key] =
      typeof prevVal === 'number'
        ? nextBool
          ? 1
          : 0
        : typeof prevVal === 'boolean'
          ? nextBool
          : typeof incomingVal === 'number'
            ? nextBool
              ? 1
              : 0
            : nextBool;
  }

  if (update.read_at !== undefined) {
    const prevReadAt = (record.read_at as number | null | undefined) ?? null;
    const nextReadAt = update.read_at ?? null;
    if (
      prevReadAt !== nextReadAt &&
      ('read_at' in record || nextReadAt !== null)
    ) {
      if (!nextRecord) nextRecord = { ...record };
      nextRecord.read_at = nextReadAt;
    }
  }

  if (update.hide_reason !== undefined) {
    const prevReason =
      (record.hide_reason as string | null | undefined) ?? null;
    const nextReason = update.hide_reason ?? null;
    if (
      prevReason !== nextReason &&
      ('hide_reason' in record || nextReason !== null)
    ) {
      if (!nextRecord) nextRecord = { ...record };
      nextRecord.hide_reason = nextReason;
    }
  }

  return (nextRecord as T | null) ?? existing;
}

/**
 * Extracts valid live-update article IDs from an incoming event payload while
 * ignoring broadcasts scoped to a different feed when viewing a single feed.
 */
export function extractLiveArticleIds(
  detail: { ids?: unknown; feedId?: unknown } | null | undefined,
  targetFeedId?: string | null,
): string[] {
  if (!Array.isArray(detail?.ids)) return [];
  if (
    targetFeedId &&
    typeof detail.feedId === 'string' &&
    detail.feedId.length > 0 &&
    detail.feedId !== targetFeedId
  ) {
    return [];
  }

  const validIds: string[] = [];
  for (const id of detail.ids) {
    if (typeof id === 'string' && id.length > 0 && id.length <= 128) {
      validIds.push(id);
    }
  }
  return validIds;
}

/**
 * Prepends newly fetched live articles onto the current stream without
 * duplicating or reordering existing items, synchronizing triage flags for
 * rendered cards, tracking post-snapshot IDs, and keeping keyboard focus
 * anchored when articles are inserted above the active card.
 */
export function mergeLiveArticles<T extends LiveArticleCandidate>(options: {
  existingArticles: T[];
  incomingArticles: T[];
  stateUpdates?: ReadonlyArray<LiveArticleStateUpdate>;
  snapshotAt?: number;
  focusedIndex: number;
  preserveFocusedArticle?: boolean;
}): {
  articles: T[];
  newArticles: T[];
  addedAfterSnapshot: string[];
  updatedIds: string[];
  focusedIndex: number;
} {
  const {
    existingArticles,
    incomingArticles,
    stateUpdates,
    snapshotAt,
    focusedIndex,
    preserveFocusedArticle = false,
  } = options;

  const stateById = new Map<string, LiveArticleStateUpdate>();
  if (stateUpdates) {
    for (const state of stateUpdates) {
      if (state && typeof state.id === 'string' && state.id.length > 0) {
        stateById.set(state.id, state);
      }
    }
  }

  const seenIds = new Set(existingArticles.map((article) => article.id));
  const newArticles: T[] = [];
  for (const article of incomingArticles) {
    if (seenIds.has(article.id)) {
      if (!stateById.has(article.id)) {
        stateById.set(article.id, article as unknown as LiveArticleStateUpdate);
      }
      continue;
    }
    seenIds.add(article.id);
    newArticles.push(article);
  }

  const updatedIds: string[] = [];
  let reconciledExisting = existingArticles;
  if (stateById.size > 0 && existingArticles.length > 0) {
    let nextExisting: T[] | null = null;
    for (let i = 0; i < existingArticles.length; i += 1) {
      const current = existingArticles[i];
      const update = stateById.get(current.id);
      if (!update) continue;
      const synced = syncArticleTriageState(current, update);
      if (synced !== current) {
        if (!nextExisting) nextExisting = [...existingArticles];
        nextExisting[i] = synced;
        updatedIds.push(current.id);
      }
    }
    if (nextExisting) {
      reconciledExisting = nextExisting;
    }
  }

  if (newArticles.length === 0) {
    return {
      articles: reconciledExisting,
      newArticles: [],
      addedAfterSnapshot: [],
      updatedIds,
      focusedIndex,
    };
  }

  const addedAfterSnapshot: string[] = [];
  if (typeof snapshotAt === 'number' && Number.isFinite(snapshotAt)) {
    for (const article of newArticles) {
      if (
        typeof article.fetched_at === 'number' &&
        article.fetched_at > snapshotAt
      ) {
        addedAfterSnapshot.push(article.id);
      }
    }
  }

  const nextFocusedIndex =
    reconciledExisting.length > 0 && preserveFocusedArticle
      ? focusedIndex + newArticles.length
      : focusedIndex;

  return {
    articles: [...newArticles, ...reconciledExisting],
    newArticles,
    addedAfterSnapshot,
    updatedIds,
    focusedIndex: nextFocusedIndex,
  };
}

export function buildLiveArticlesRequestUrl(options: {
  origin: string;
  feedId?: string | null;
  searchParams?: Record<string, string>;
  isDeltaRequest?: boolean;
  deltaWatermark?: number | null;
  liveOnlyIds?: Iterable<string>;
  renderedStateIds?: ReadonlyArray<string>;
  requestedIds?: ReadonlyArray<string>;
}): URL {
  const {
    origin,
    feedId,
    searchParams = {},
    isDeltaRequest = false,
    deltaWatermark = null,
    liveOnlyIds = [],
    renderedStateIds = [],
    requestedIds = [],
  } = options;

  const url = new URL('/api/articles', origin);
  if (feedId) url.searchParams.set('feedId', feedId);
  for (const [key, value] of Object.entries(searchParams)) {
    if (
      isDeltaRequest &&
      (key === 'snapshotAt' || key === 'snapshotRevision')
    ) {
      continue;
    }
    url.searchParams.set(key, String(value));
  }

  if (isDeltaRequest) {
    if (deltaWatermark !== null) {
      url.searchParams.set('afterSnapshotAt', String(deltaWatermark));
    } else if (requestedIds.length === 0) {
      url.searchParams.set('stateOnly', '1');
    }
    url.searchParams.set('limit', '100');
    const liveExcluded = Array.from(liveOnlyIds).slice(0, 180);
    if (liveExcluded.length > 0) {
      url.searchParams.set('excludeIds', liveExcluded.join(','));
    }
    const cappedStateIds = renderedStateIds.slice(0, 500);
    if (cappedStateIds.length > 0) {
      url.searchParams.set('stateIds', cappedStateIds.join(','));
    }
  }

  for (const id of requestedIds) {
    url.searchParams.append('id', id);
  }

  return url;
}
