import {
  clearOfflineStores,
  getAllRecords,
  getMetaValue,
  normalizeOfflineScope,
  putMetaValue,
  putRecords,
  replaceRecords,
  scopedKey,
} from './db';
import { applyMutationToArticle, matchesOfflineVisibility } from './state';
import {
  DEFAULT_OFFLINE_LIMITS,
  OFFLINE_CACHE_VERSION,
  type CachedArticle,
  type CachedDigest,
  type OfflineArticle,
  type OfflineDigest,
  type OfflineMutation,
  type OfflineMutationType,
  type OfflineLibrarySnapshot,
  type OfflineStorageLimits,
  type OfflineJsonValue,
} from './types';

const ACTIVE_SCOPE_KEY = 'active-scope';

let operationQueue: Promise<void> = Promise.resolve();

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function now(): number {
  return Date.now();
}

function normalizeLimits(limits: OfflineStorageLimits = {}) {
  return {
    articles: Math.max(
      0,
      Math.floor(limits.articles ?? DEFAULT_OFFLINE_LIMITS.articles),
    ),
    savedArticles: Math.max(
      0,
      Math.floor(limits.savedArticles ?? DEFAULT_OFFLINE_LIMITS.savedArticles),
    ),
    digests: Math.max(
      0,
      Math.floor(limits.digests ?? DEFAULT_OFFLINE_LIMITS.digests),
    ),
  };
}

async function activateOfflineUserInternal(userScope: string): Promise<string> {
  const scope = normalizeOfflineScope(userScope);
  const previousScope = await getMetaValue(ACTIVE_SCOPE_KEY);

  // Account switches are a hard privacy boundary. A single-origin PWA must
  // not leave the previous account's articles available to the next one.
  if (previousScope !== undefined && previousScope !== scope) {
    await clearOfflineStores();
  }

  if (previousScope !== scope) {
    await putMetaValue(ACTIVE_SCOPE_KEY, scope);
    await putMetaValue('cache-version', OFFLINE_CACHE_VERSION);
  }
  return scope;
}

export async function activateOfflineUser(userScope: string): Promise<string> {
  return serialize(() => activateOfflineUserInternal(userScope));
}

function preserveArticleContent(
  incomingContent: string | null | undefined,
  previousContent: string | null | undefined,
): string | null | undefined {
  if (typeof incomingContent === 'string' && incomingContent.length > 0) {
    if (
      typeof previousContent === 'string' &&
      previousContent.length > incomingContent.length
    ) {
      return previousContent;
    }
    return incomingContent;
  }
  return previousContent ?? incomingContent;
}

function makeCachedArticle(
  scope: string,
  article: OfflineArticle,
  previous?: CachedArticle,
): CachedArticle {
  const timestamp = now();
  const normalized = normalizeArticleFlags(article);
  const candidate: CachedArticle = {
    ...normalized,
    cacheVersion: OFFLINE_CACHE_VERSION,
    scope,
    key: scopedKey(scope, article.id),
    cachedAt: previous?.cachedAt ?? timestamp,
    updatedAt: timestamp,
  };
  if (previous && !hasCachedArticleChanged(previous, candidate)) {
    return previous;
  }
  return candidate;
}

function hasCachedArticleChanged(
  previous: CachedArticle,
  next: CachedArticle,
): boolean {
  return (
    previous.id !== next.id ||
    previous.url !== next.url ||
    previous.title !== next.title ||
    (previous.author ?? null) !== (next.author ?? null) ||
    (previous.summary ?? null) !== (next.summary ?? null) ||
    (previous.content ?? null) !== (next.content ?? null) ||
    (previous.image_url ?? null) !== (next.image_url ?? null) ||
    (previous.published_at ?? null) !== (next.published_at ?? null) ||
    (previous.fetched_at ?? null) !== (next.fetched_at ?? null) ||
    (previous.feed_id ?? null) !== (next.feed_id ?? null) ||
    (previous.feed_title ?? null) !== (next.feed_title ?? null) ||
    (previous.feed_url ?? null) !== (next.feed_url ?? null) ||
    (previous.feed_site_url ?? null) !== (next.feed_site_url ?? null) ||
    (previous.feed_open_mode ?? null) !== (next.feed_open_mode ?? null) ||
    (previous.feed_enabled ?? null) !== (next.feed_enabled ?? null) ||
    (previous.cleared_at ?? null) !== (next.cleared_at ?? null) ||
    Boolean(previous.read) !== Boolean(next.read) ||
    Boolean(previous.saved) !== Boolean(next.saved) ||
    Boolean(previous.hidden) !== Boolean(next.hidden) ||
    Boolean(previous.thumbs_up) !== Boolean(next.thumbs_up) ||
    Boolean(previous.thumbs_down) !== Boolean(next.thumbs_down) ||
    (previous.heuristic_score ?? null) !== (next.heuristic_score ?? null) ||
    (previous.combined_score ?? null) !== (next.combined_score ?? null) ||
    (previous.offline_rank_score ?? null) !== (next.offline_rank_score ?? null)
  );
}

function normalizeArticleFlags<T extends OfflineArticle>(article: T): T {
  return {
    ...article,
    ...(article.feed_enabled !== undefined && article.feed_enabled !== null
      ? { feed_enabled: Boolean(article.feed_enabled) }
      : {}),
    read: Boolean(article.read),
    saved: Boolean(article.saved),
    hidden: Boolean(article.hidden),
    thumbs_up: Boolean(article.thumbs_up),
    thumbs_down: Boolean(article.thumbs_down),
  };
}

function getArticleRankScore(article: OfflineArticle): number | null {
  if (
    typeof article.offline_rank_score === 'number' &&
    Number.isFinite(article.offline_rank_score)
  ) {
    return article.offline_rank_score;
  }
  if (
    typeof article.combined_score === 'number' &&
    Number.isFinite(article.combined_score) &&
    article.combined_score > 0
  ) {
    return article.combined_score;
  }
  if (
    typeof article.heuristic_score === 'number' &&
    Number.isFinite(article.heuristic_score)
  ) {
    return article.heuristic_score;
  }
  return null;
}

function sortArticles(a: CachedArticle, b: CachedArticle): number {
  const aScore = getArticleRankScore(a);
  const bScore = getArticleRankScore(b);
  if (aScore !== null || bScore !== null) {
    const aUnread = !a.read && matchesOfflineVisibility(a) ? 1 : 0;
    const bUnread = !b.read && matchesOfflineVisibility(b) ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
    const scoreDiff = (bScore ?? -Infinity) - (aScore ?? -Infinity);
    if (scoreDiff !== 0) return scoreDiff;
  }
  const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
  const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
  return bDate - aDate || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

function applyPendingIntent(
  scope: string,
  article: OfflineArticle,
  mutations: OfflineMutation[],
): OfflineArticle {
  return mutations
    .filter(
      (mutation) =>
        mutation.scope === scope && mutation.articleId === article.id,
    )
    .sort((a, b) => a.sequence - b.sequence)
    .reduce(
      (current, mutation) => applyMutationToArticle(current, mutation.type),
      article,
    );
}

function trimArticles(
  records: CachedArticle[],
  limits: ReturnType<typeof normalizeLimits>,
  protectedSavedKeys: Set<string> = new Set(),
): CachedArticle[] {
  const savedArticles = records
    .filter((article) => article.saved === true)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const protectedSaved = savedArticles.filter((article) =>
    protectedSavedKeys.has(article.key),
  );
  const otherSaved = savedArticles
    .filter((article) => !protectedSavedKeys.has(article.key))
    .slice(0, Math.max(0, limits.savedArticles - protectedSaved.length));
  const saved = [...protectedSaved, ...otherSaved];
  const savedKeys = new Set(saved.map((article) => article.key));
  const nonSaved = records.filter((article) => !savedKeys.has(article.key));
  const unreadVisible = nonSaved
    .filter((article) => !article.read && matchesOfflineVisibility(article))
    .sort(sortArticles);
  const restNonSaved = nonSaved
    .filter((article) => article.read || !matchesOfflineVisibility(article))
    .sort(sortArticles);
  const recent = [...unreadVisible, ...restNonSaved].slice(0, limits.articles);
  return [...saved, ...recent];
}

function getPendingSaveKeys(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  const latestByArticle = new Map<string, OfflineMutation>();
  for (const mutation of mutations
    .filter(
      (candidate) =>
        candidate.scope === scope &&
        (candidate.type === 'save' || candidate.type === 'unsave'),
    )
    .sort((a, b) => a.sequence - b.sequence)) {
    latestByArticle.set(mutation.articleId, mutation);
  }
  return new Set(
    [...latestByArticle.values()]
      .filter((mutation) => mutation.type === 'save')
      .map((mutation) => scopedKey(scope, mutation.articleId)),
  );
}

async function getScopedArticles(scope: string): Promise<CachedArticle[]> {
  const records = await getAllRecords<CachedArticle>('articles');
  return records
    .filter(
      (article) =>
        article.scope === scope &&
        article.cacheVersion === OFFLINE_CACHE_VERSION,
    )
    .map(normalizeArticleFlags);
}

async function commitArticleChanges(
  existing: CachedArticle[],
  kept: CachedArticle[],
): Promise<void> {
  const existingByKey = new Map(
    existing.map((article) => [article.key, article]),
  );
  const keptKeys = new Set(kept.map((article) => article.key));
  const deleteKeys = existing
    .filter((article) => !keptKeys.has(article.key))
    .map((article) => article.key);
  const changedRecords = kept.filter((article) => {
    const previous = existingByKey.get(article.key);
    return !previous || hasCachedArticleChanged(previous, article);
  });
  await replaceRecords('articles', changedRecords, deleteKeys);
}

export async function cacheArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  return serialize(async () => {
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const merged = new Map(existing.map((article) => [article.key, article]));
    for (const article of articles) {
      if (article.id) {
        const key = scopedKey(scope, article.id);
        const previous = merged.get(key);
        const withLocalIntent = applyPendingIntent(
          scope,
          {
            ...previous,
            ...article,
            content: preserveArticleContent(article.content, previous?.content),
          },
          pending,
        );
        merged.set(key, makeCachedArticle(scope, withLocalIntent, previous));
      }
    }
    const kept = trimArticles(
      [...merged.values()],
      normalizeLimits(limits),
      pendingSaveKeys,
    );
    await commitArticleChanges(existing, kept);
  });
}

export async function cacheSavedArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  return serialize(async () => {
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const incomingIds = new Set(articles.map((article) => article.id));
    const retained = existing
      .map((article) =>
        makeCachedArticle(
          scope,
          applyPendingIntent(scope, article, pending),
          article,
        ),
      )
      .filter(
        (article) =>
          article.saved !== true ||
          incomingIds.has(article.id) ||
          pendingSaveKeys.has(article.key),
      );
    const merged = new Map(retained.map((article) => [article.key, article]));
    const incoming = articles.map((article) => {
      const key = scopedKey(scope, article.id);
      const previous = merged.get(key);
      const withLocalIntent = applyPendingIntent(
        scope,
        {
          ...previous,
          ...article,
          content: preserveArticleContent(article.content, previous?.content),
          saved: true,
        },
        pending,
      );
      return makeCachedArticle(scope, withLocalIntent, previous);
    });
    for (const article of incoming) merged.set(article.key, article);
    const kept = trimArticles(
      [...merged.values()],
      normalizeLimits(limits),
      pendingSaveKeys,
    );
    await commitArticleChanges(existing, kept);
  });
}

export async function getCachedArticles(
  userScope: string,
  options: { savedOnly?: boolean; limit?: number } = {},
): Promise<CachedArticle[]> {
  const scope = normalizeOfflineScope(userScope);
  const articles = (await getScopedArticles(scope))
    .filter((article) => !options.savedOnly || article.saved === true)
    .sort(sortArticles);
  return options.limit === undefined
    ? articles
    : articles.slice(0, Math.max(0, options.limit));
}

export async function getCachedSavedArticles(
  userScope: string,
  limit?: number,
): Promise<CachedArticle[]> {
  return getCachedArticles(userScope, { savedOnly: true, limit });
}

function getDigestWindowDays(digest: OfflineDigest): number | null {
  if (
    digest.payload &&
    typeof digest.payload === 'object' &&
    !Array.isArray(digest.payload)
  ) {
    const rawDays = (digest.payload as Record<string, unknown>).windowDays;
    if (
      typeof rawDays === 'number' &&
      Number.isInteger(rawDays) &&
      rawDays >= 1 &&
      rawDays <= 30
    ) {
      return rawDays;
    }
  }
  const match = /^briefing-(\d+)(?:-\d+)?$/.exec(digest.id);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 30) {
      return parsed;
    }
  }
  return null;
}

function canonicalDigestId(digest: OfflineDigest): string {
  const windowDays = getDigestWindowDays(digest);
  return windowDays !== null ? `briefing-${windowDays}` : digest.id;
}

function isAiDigestPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  if (record.aiGenerated === true || record.source === 'ai') return true;
  if (record.aiGenerated === false || record.source === 'fallback') {
    return false;
  }
  const briefing =
    record.briefing &&
    typeof record.briefing === 'object' &&
    !Array.isArray(record.briefing)
      ? (record.briefing as Record<string, unknown>)
      : null;
  const headline =
    typeof briefing?.headline === 'string' && briefing.headline.trim()
      ? briefing.headline.trim()
      : typeof record.headline === 'string'
        ? record.headline.trim()
        : '';
  return (
    Boolean(headline) &&
    headline !== 'A calm look at your reading' &&
    headline !== 'Calm Daily Briefing'
  );
}

function isFallbackDigestPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  return record.aiGenerated === false || record.source === 'fallback';
}

function makeCachedDigest(
  scope: string,
  digest: OfflineDigest,
  previous?: CachedDigest,
): CachedDigest {
  const timestamp = now();
  return {
    ...digest,
    cacheVersion: OFFLINE_CACHE_VERSION,
    scope,
    key: scopedKey(scope, digest.id),
    cachedAt: previous?.cachedAt ?? timestamp,
    updatedAt: timestamp,
  };
}

export async function cacheDigest(
  userScope: string,
  digest: OfflineDigest,
  limits: OfflineStorageLimits = {},
): Promise<void> {
  return serialize(async () => {
    const scope = await activateOfflineUserInternal(userScope);
    const existing = (await getAllRecords<CachedDigest>('digests')).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
    const windowDays = getDigestWindowDays(digest);
    const normalizedId = canonicalDigestId(digest);
    const targetKey = scopedKey(scope, normalizedId);

    const merged = new Map<string, CachedDigest>();
    let bestExistingForWindow: CachedDigest | undefined;

    for (const item of existing) {
      const matchesTarget =
        item.key === targetKey ||
        (windowDays !== null && getDigestWindowDays(item) === windowDays);
      if (!matchesTarget) {
        merged.set(item.key, item);
        continue;
      }
      if (!bestExistingForWindow) {
        bestExistingForWindow = item;
      } else {
        const currentIsAi = isAiDigestPayload(bestExistingForWindow.payload);
        const candidateIsAi = isAiDigestPayload(item.payload);
        if (
          (!currentIsAi && candidateIsAi) ||
          (currentIsAi === candidateIsAi &&
            item.updatedAt > bestExistingForWindow.updatedAt)
        ) {
          bestExistingForWindow = item;
        }
      }
    }

    if (
      bestExistingForWindow &&
      isAiDigestPayload(bestExistingForWindow.payload) &&
      isFallbackDigestPayload(digest.payload)
    ) {
      merged.set(targetKey, {
        ...bestExistingForWindow,
        id: normalizedId,
        key: targetKey,
      });
    } else {
      merged.set(
        targetKey,
        makeCachedDigest(
          scope,
          { ...digest, id: normalizedId },
          bestExistingForWindow,
        ),
      );
    }

    const kept = [...merged.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, normalizeLimits(limits).digests);
    const keptKeys = new Set(kept.map((item) => item.key));
    const deleteKeys = existing
      .filter((item) => !keptKeys.has(item.key))
      .map((item) => item.key);
    await replaceRecords('digests', kept, deleteKeys);
  });
}

export async function getCachedDigests(
  userScope: string,
  limit?: number,
): Promise<CachedDigest[]> {
  const scope = normalizeOfflineScope(userScope);
  const digests = (await getAllRecords<CachedDigest>('digests'))
    .filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return limit === undefined ? digests : digests.slice(0, Math.max(0, limit));
}

export async function cacheOfflineSnapshot(
  userScope: string,
  snapshot: OfflineLibrarySnapshot,
  limits: OfflineStorageLimits = {},
): Promise<void> {
  await serialize(async () => {
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const pendingArticleKeys = new Set(
      pending
        .filter((mutation) => mutation.scope === scope)
        .map((mutation) => scopedKey(scope, mutation.articleId)),
    );
    const existingByKey = new Map(
      existing.map((article) => [article.key, article]),
    );
    const reconciled = new Map<string, CachedArticle>();

    const incomingArticles = [
      ...(snapshot.articles ?? []),
      ...(snapshot.savedArticles ?? []).map((article) => ({
        ...article,
        saved: true,
      })),
    ];

    for (const article of incomingArticles) {
      if (!article.id) continue;
      const key = scopedKey(scope, article.id);
      const previous = reconciled.get(key) ?? existingByKey.get(key);
      const withLocalIntent = applyPendingIntent(
        scope,
        {
          ...previous,
          ...article,
          content: preserveArticleContent(article.content, previous?.content),
        },
        pending,
      );
      reconciled.set(
        key,
        makeCachedArticle(scope, withLocalIntent, existingByKey.get(key)),
      );
    }

    for (const previous of existing) {
      if (reconciled.has(previous.key)) continue;
      if (
        pendingSaveKeys.has(previous.key) ||
        pendingArticleKeys.has(previous.key)
      ) {
        const withLocalIntent = applyPendingIntent(
          scope,
          {
            ...previous,
            saved: pendingSaveKeys.has(previous.key),
          },
          pending,
        );
        reconciled.set(
          previous.key,
          makeCachedArticle(scope, withLocalIntent, previous),
        );
      }
    }

    const kept = trimArticles(
      [...reconciled.values()],
      normalizeLimits(limits),
      pendingSaveKeys,
    );
    await commitArticleChanges(existing, kept);
  });

  for (const digest of snapshot.digests ?? []) {
    await cacheDigest(userScope, digest, limits);
  }
}

type FeedReconcileAction =
  | { type: 'delete' }
  | { type: 'clear' }
  | {
      type: 'update';
      enabled: boolean;
      title?: string | null;
      openMode?: string | null;
    };

function isFlagTrue(value: unknown): boolean {
  return value === true || value === 1;
}

function reconcileDigestPayloadForFeed(
  payload: OfflineJsonValue,
  feedId: string,
  action: FeedReconcileAction,
): { changed: boolean; empty: boolean; payload: OfflineJsonValue } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { changed: false, empty: false, payload };
  }

  const record = payload as Record<string, unknown>;
  let changed = false;
  const removedIds = new Set<string>();

  const reconcileArticleRecord = (
    rawArticle: unknown,
  ): { keep: boolean; article: Record<string, unknown> | null } => {
    if (
      !rawArticle ||
      typeof rawArticle !== 'object' ||
      Array.isArray(rawArticle)
    ) {
      return { keep: true, article: null };
    }
    const art = rawArticle as Record<string, unknown>;
    if (art.feed_id !== feedId) {
      return { keep: true, article: art };
    }
    const artId = typeof art.id === 'string' ? art.id : '';
    if (action.type === 'delete') {
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }
    if (action.type === 'clear') {
      if (isFlagTrue(art.saved)) {
        return { keep: true, article: art };
      }
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }
    if (!action.enabled) {
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }

    const nextTitle =
      action.title !== undefined ? action.title : art.feed_title;
    const nextOpenMode =
      action.openMode !== undefined ? action.openMode : art.feed_open_mode;
    if (nextTitle !== art.feed_title || nextOpenMode !== art.feed_open_mode) {
      changed = true;
      return {
        keep: true,
        article: {
          ...art,
          ...(action.title !== undefined ? { feed_title: action.title } : {}),
          ...(action.openMode !== undefined
            ? { feed_open_mode: action.openMode }
            : {}),
        },
      };
    }
    return { keep: true, article: art };
  };

  const reconcileArticleArray = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    const next: unknown[] = [];
    for (const item of value) {
      const res = reconcileArticleRecord(item);
      if (!res.keep) continue;
      next.push(res.article ?? item);
    }
    return next;
  };

  const reconcileStoryArray = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    const next: Array<Record<string, unknown>> = [];
    for (const rawStory of value) {
      if (
        !rawStory ||
        typeof rawStory !== 'object' ||
        Array.isArray(rawStory)
      ) {
        continue;
      }
      const story = rawStory as Record<string, unknown>;
      const res = reconcileArticleRecord(story.article);
      if (!res.keep) continue;
      next.push(
        res.article && res.article !== story.article
          ? { ...story, article: res.article }
          : story,
      );
    }
    return next;
  };

  const hadAllArticles =
    Array.isArray(record.allArticles) && record.allArticles.length > 0;
  const nextAllArticles = reconcileArticleArray(record.allArticles);
  let nextTopStories = reconcileStoryArray(record.topStories);
  let nextMissedStories = reconcileStoryArray(record.missedStories);

  let nextBriefing = record.briefing;
  if (
    record.briefing &&
    typeof record.briefing === 'object' &&
    !Array.isArray(record.briefing)
  ) {
    const briefingObj = record.briefing as Record<string, unknown>;
    nextBriefing = {
      ...briefingObj,
      topSignal: reconcileStoryArray(briefingObj.topSignal),
      worthYourTime: reconcileStoryArray(briefingObj.worthYourTime),
      whatChanged: reconcileStoryArray(briefingObj.whatChanged),
    };
  }

  let nextThemes = record.themes;
  if (Array.isArray(record.themes)) {
    const updatedThemes: unknown[] = [];
    for (const rawTheme of record.themes) {
      if (
        !rawTheme ||
        typeof rawTheme !== 'object' ||
        Array.isArray(rawTheme)
      ) {
        updatedThemes.push(rawTheme);
        continue;
      }
      const theme = rawTheme as Record<string, unknown>;
      if (!Array.isArray(theme.articles)) {
        updatedThemes.push(theme);
        continue;
      }
      const hadArticles = theme.articles.length > 0;
      const articles = reconcileArticleArray(theme.articles) as unknown[];
      if (hadArticles && articles.length === 0) {
        changed = true;
        continue;
      }
      updatedThemes.push({ ...theme, articles });
    }
    nextThemes = updatedThemes;
  }

  let nextClusters = record.clusters;
  const clusterByArticleId = new Map<string, Record<string, unknown>>();
  if (Array.isArray(record.clusters)) {
    const remainingFeedByArticleId = new Map<string, string>();
    if (Array.isArray(nextAllArticles)) {
      for (const item of nextAllArticles) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const art = item as Record<string, unknown>;
          if (typeof art.id === 'string' && typeof art.feed_id === 'string') {
            remainingFeedByArticleId.set(art.id, art.feed_id);
          }
        }
      }
    }
    const updatedClusters: Array<Record<string, unknown>> = [];
    for (const rawCluster of record.clusters) {
      if (
        !rawCluster ||
        typeof rawCluster !== 'object' ||
        Array.isArray(rawCluster)
      ) {
        continue;
      }
      const cluster = rawCluster as Record<string, unknown>;
      const rawIds = Array.isArray(cluster.articleIds)
        ? cluster.articleIds.filter(
            (id): id is string => typeof id === 'string',
          )
        : [];
      const articleIds = rawIds.filter((id) => !removedIds.has(id));
      if (rawIds.length !== articleIds.length) changed = true;
      if (articleIds.length === 0) {
        changed = true;
        continue;
      }
      const rawFeedIds = Array.isArray(cluster.feedIds)
        ? cluster.feedIds.filter((id): id is string => typeof id === 'string')
        : [];
      const feedIds =
        remainingFeedByArticleId.size > 0
          ? Array.from(
              new Set(
                articleIds
                  .map((id) => remainingFeedByArticleId.get(id))
                  .filter((id): id is string => Boolean(id)),
              ),
            )
          : action.type === 'delete' ||
              (action.type === 'update' && !action.enabled)
            ? rawFeedIds.filter((id) => id !== feedId)
            : rawFeedIds;
      const representativeId =
        typeof cluster.representativeId === 'string' &&
        articleIds.includes(cluster.representativeId)
          ? cluster.representativeId
          : articleIds[0];
      const nextCluster = {
        ...cluster,
        representativeId,
        articleIds,
        feedIds:
          feedIds.length > 0
            ? feedIds
            : rawFeedIds.filter((id) => id !== feedId),
      };
      updatedClusters.push(nextCluster);
      for (const id of articleIds) clusterByArticleId.set(id, nextCluster);
    }
    nextClusters = updatedClusters;
  }

  if (removedIds.size > 0) {
    const pruneRelatedOnStories = (stories: unknown): unknown => {
      if (!Array.isArray(stories)) return stories;
      return stories.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return entry;
        }
        const story = entry as Record<string, unknown>;
        const art =
          story.article && typeof story.article === 'object'
            ? (story.article as Record<string, unknown>)
            : null;
        const artId = typeof art?.id === 'string' ? art.id : '';
        const related = Array.isArray(story.relatedArticleIds)
          ? story.relatedArticleIds.filter(
              (id): id is string =>
                typeof id === 'string' && !removedIds.has(id),
            )
          : [];
        const cluster = artId ? clusterByArticleId.get(artId) : undefined;
        const clusterFeedCount = Array.isArray(cluster?.feedIds)
          ? cluster.feedIds.length
          : undefined;
        return {
          ...story,
          ...(Array.isArray(story.relatedArticleIds)
            ? {
                relatedArticleIds:
                  related.length > 0 ? related : artId ? [artId] : [],
              }
            : {}),
          ...(clusterFeedCount !== undefined
            ? { sourceCount: Math.max(1, clusterFeedCount) }
            : {}),
        };
      });
    };

    nextTopStories = pruneRelatedOnStories(nextTopStories);
    nextMissedStories = pruneRelatedOnStories(nextMissedStories);
    if (
      nextBriefing &&
      typeof nextBriefing === 'object' &&
      !Array.isArray(nextBriefing)
    ) {
      const briefingObj = nextBriefing as Record<string, unknown>;
      nextBriefing = {
        ...briefingObj,
        topSignal: pruneRelatedOnStories(briefingObj.topSignal),
        worthYourTime: pruneRelatedOnStories(briefingObj.worthYourTime),
        whatChanged: pruneRelatedOnStories(briefingObj.whatChanged),
      };
    }
  }

  let nextActiveFeeds = record.activeFeeds;
  if (hadAllArticles && Array.isArray(nextAllArticles)) {
    const counts = new Map<
      string,
      { feedId: string; title: string; count: number }
    >();
    for (const rawArt of nextAllArticles) {
      if (!rawArt || typeof rawArt !== 'object' || Array.isArray(rawArt)) {
        continue;
      }
      const art = rawArt as Record<string, unknown>;
      const fId = typeof art.feed_id === 'string' ? art.feed_id : '';
      if (!fId) continue;
      const rawTitle =
        typeof art.feed_title === 'string' ? art.feed_title.trim() : '';
      const current = counts.get(fId) || {
        feedId: fId,
        title: rawTitle || 'Unknown Feed',
        count: 0,
      };
      current.count += 1;
      counts.set(fId, current);
    }
    nextActiveFeeds = [...counts.values()].sort(
      (a, b) =>
        b.count - a.count ||
        a.title.localeCompare(b.title) ||
        a.feedId.localeCompare(b.feedId),
    );
  } else if (Array.isArray(record.activeFeeds)) {
    const updatedFeeds: unknown[] = [];
    for (const rawFeed of record.activeFeeds) {
      if (!rawFeed || typeof rawFeed !== 'object' || Array.isArray(rawFeed)) {
        updatedFeeds.push(rawFeed);
        continue;
      }
      const feedEntry = rawFeed as Record<string, unknown>;
      if (feedEntry.feedId !== feedId) {
        updatedFeeds.push(feedEntry);
        continue;
      }
      if (
        action.type === 'delete' ||
        action.type === 'clear' ||
        (action.type === 'update' && !action.enabled)
      ) {
        changed = true;
        continue;
      }
      if (action.type === 'update' && action.title !== undefined) {
        const nextTitle = action.title?.trim() || 'Unknown Feed';
        if (nextTitle !== feedEntry.title) {
          changed = true;
          updatedFeeds.push({ ...feedEntry, title: nextTitle });
          continue;
        }
      }
      updatedFeeds.push(feedEntry);
    }
    nextActiveFeeds = updatedFeeds;
  }

  if (!changed) {
    return { changed: false, empty: false, payload };
  }

  const nextRecord: Record<string, unknown> = {
    ...record,
    ...(Array.isArray(record.allArticles)
      ? { allArticles: nextAllArticles }
      : {}),
    ...(Array.isArray(record.topStories) ? { topStories: nextTopStories } : {}),
    ...(Array.isArray(record.missedStories)
      ? { missedStories: nextMissedStories }
      : {}),
    ...(nextBriefing !== undefined ? { briefing: nextBriefing } : {}),
    ...(Array.isArray(record.themes) ? { themes: nextThemes } : {}),
    ...(Array.isArray(record.clusters) ? { clusters: nextClusters } : {}),
    ...(Array.isArray(record.activeFeeds)
      ? { activeFeeds: nextActiveFeeds }
      : {}),
  };

  if (Array.isArray(nextAllArticles)) {
    const artRecords = nextAllArticles.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );
    const totalArticles = artRecords.length;
    const totalFeeds = new Set(
      artRecords
        .map((item) => item.feed_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ).size;
    const unreadArticles = artRecords.filter(
      (item) => !isFlagTrue(item.read),
    ).length;
    const savedArticles = artRecords.filter((item) =>
      isFlagTrue(item.saved),
    ).length;
    const readCount = totalArticles - unreadArticles;
    const visibleUnread = artRecords.filter(
      (item) => !isFlagTrue(item.read) && !isFlagTrue(item.hidden),
    ).length;
    const hiddenRead = artRecords.filter(
      (item) => isFlagTrue(item.read) && isFlagTrue(item.hidden),
    ).length;
    const deduplicatedArticles = Array.isArray(nextClusters)
      ? nextClusters.length
      : Math.min(Number(record.deduplicatedArticles) || 0, totalArticles);
    const pageLimit = Math.max(1, Number(record.limit) || 60);

    nextRecord.totalArticles = totalArticles;
    nextRecord.totalFeeds = totalFeeds;
    nextRecord.unreadArticles = unreadArticles;
    nextRecord.savedArticles = savedArticles;
    nextRecord.deduplicatedArticles = deduplicatedArticles;
    nextRecord.totalPages = Math.max(1, Math.ceil(totalArticles / pageLimit));

    if (
      record.inclusionCounts &&
      typeof record.inclusionCounts === 'object' &&
      !Array.isArray(record.inclusionCounts)
    ) {
      const prevInclusion = record.inclusionCounts as Record<string, unknown>;
      const excludedArticles = Math.max(
        0,
        Number(prevInclusion.excludedArticles) || 0,
      );
      nextRecord.inclusionCounts = {
        ...prevInclusion,
        windowArticles: totalArticles + excludedArticles,
        eligibleArticles: totalArticles,
        visibleUnread,
        hiddenRead,
        read: readCount,
        unread: unreadArticles,
        saved: savedArticles,
        deduplicatedArticles,
        duplicateArticles: Math.max(0, totalArticles - deduplicatedArticles),
      };
    }
  }

  const empty =
    hadAllArticles &&
    Array.isArray(nextAllArticles) &&
    nextAllArticles.length === 0;

  return {
    changed: true,
    empty,
    payload: nextRecord as OfflineJsonValue,
  };
}

export async function reconcileCachedFeed(
  userScope: string,
  feedId: string,
  action: FeedReconcileAction,
): Promise<void> {
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const existing = await getScopedArticles(scope);
    const updated: CachedArticle[] = [];

    for (const article of existing) {
      if (article.feed_id !== feedId) {
        updated.push(article);
        continue;
      }
      if (action.type === 'delete') {
        continue;
      }
      if (action.type === 'clear') {
        if (article.saved === true) {
          updated.push(article);
        }
        continue;
      }
      if (action.type !== 'update') continue;
      if (!action.enabled && article.saved !== true) {
        continue;
      }
      updated.push(
        makeCachedArticle(
          scope,
          {
            ...article,
            feed_enabled: action.enabled,
            ...(action.title !== undefined ? { feed_title: action.title } : {}),
            ...(action.openMode !== undefined
              ? { feed_open_mode: action.openMode }
              : {}),
          },
          article,
        ),
      );
    }

    await commitArticleChanges(existing, updated);

    const existingDigests = (
      await getAllRecords<CachedDigest>('digests')
    ).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
    const updatedDigests: CachedDigest[] = [];
    const deletedDigestKeys: string[] = [];
    for (const digest of existingDigests) {
      const reconciled = reconcileDigestPayloadForFeed(
        digest.payload,
        feedId,
        action,
      );
      if (!reconciled.changed) continue;
      if (reconciled.empty) {
        deletedDigestKeys.push(digest.key);
        continue;
      }
      updatedDigests.push({
        ...digest,
        payload: reconciled.payload,
        updatedAt: now(),
      });
    }
    if (updatedDigests.length > 0 || deletedDigestKeys.length > 0) {
      await replaceRecords('digests', updatedDigests, deletedDigestKeys);
    }
  });
}

function isOfflineDigest(value: unknown): value is OfflineDigest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const digest = value as Partial<OfflineDigest>;
  return (
    typeof digest.id === 'string' &&
    digest.id.trim().length > 0 &&
    digest.payload !== undefined
  );
}

function isOfflineArticle(value: unknown): value is OfflineArticle {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const article = value as Partial<OfflineArticle>;
  return (
    typeof article.id === 'string' &&
    typeof article.url === 'string' &&
    typeof article.title === 'string'
  );
}

/** Refresh bounded private article bodies from an authenticated, no-store API. */
export async function refreshOfflineArticleBodies(
  userScope: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }

  const response = await fetchImpl('/api/offline/articles', {
    credentials: 'include',
    cache: 'no-store',
    ...(typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
      ? { signal: AbortSignal.timeout(15_000) }
      : {}),
  });
  if (!response.ok) return false;

  const payload: unknown = await response.json();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const snapshot = payload as {
    articles?: unknown;
    savedArticles?: unknown;
    digests?: unknown;
  };
  if (
    !Array.isArray(snapshot.articles) ||
    !Array.isArray(snapshot.savedArticles)
  ) {
    return false;
  }

  await cacheOfflineSnapshot(userScope, {
    articles: snapshot.articles.filter(isOfflineArticle),
    savedArticles: snapshot.savedArticles.filter(isOfflineArticle),
    ...(Array.isArray(snapshot.digests)
      ? { digests: snapshot.digests.filter(isOfflineDigest) }
      : {}),
  });
  return true;
}

export async function applyMutationToCachedArticle(
  userScope: string,
  articleId: string,
  type: OfflineMutationType,
): Promise<void> {
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const articles = await getScopedArticles(scope);
    const article = articles.find((item) => item.id === articleId);
    if (!article) return;
    const updated = makeCachedArticle(
      scope,
      applyMutationToArticle(article, type),
      article,
    );
    if (updated === article) return;
    await putRecords('articles', [updated]);
  });
}

export async function clearOfflinePrivateData(): Promise<void> {
  return serialize(async () => {
    await clearOfflineStores();

    if (
      typeof navigator !== 'undefined' &&
      navigator.serviceWorker?.controller
    ) {
      navigator.serviceWorker.controller.postMessage({
        type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA',
      });
    }
  });
}
