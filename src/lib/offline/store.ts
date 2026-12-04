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
import {
  applyMutationToArticle,
  hasSyntheticOfflineFallback,
  isValidOfflineHideReason,
  matchesOfflineVisibility,
  mutationDedupeKey,
  resolveOfflineHideReason,
} from './state';
import {
  inferDigestSynthesisStatus,
  WEEKLY_DIGEST_LIMIT,
} from '#lib/digest-types.ts';
import {
  DEFAULT_OFFLINE_LIMITS,
  OFFLINE_CACHE_VERSION,
  type CachedArticle,
  type CachedDigest,
  type CachedLayoutFeedItem,
  type CachedLayoutFeedSummary,
  type CacheSavedArticlesOptions,
  type GetCachedArticlesOptions,
  type OfflineArticle,
  type OfflineArticleSort,
  type OfflineDigest,
  type OfflineHideReason,
  type OfflineJsonValue,
  type OfflineLibrarySnapshot,
  type OfflineMutation,
  type OfflineMutationType,
  type OfflineStorageLimits,
  type ProtectedSavedState,
} from './types';

const ACTIVE_SCOPE_KEY = 'active-scope';
const LAYOUT_SUMMARY_KEY_PREFIX = 'layout-feed-summary:';
const READING_PROGRESS_STORAGE_KEY = 'feed-me-maybe:reading-progress';
const SIDEBAR_OPEN_CATEGORIES_STORAGE_KEY =
  'feed-me-maybe:sidebar-open-categories';
const READER_QUEUE_STORAGE_KEY = 'feed-me-maybe:reader-queue';
const ARTICLE_LIST_SCROLL_KEY_PREFIX = 'feed-me-maybe:article-list-scroll:';

export const IMMUTABLE_CHUNKS_CACHE_NAME = 'feed-me-maybe-immutable-chunks-v1';
export const OFFLINE_ARTICLES_CHANGED_EVENT =
  'feed-me-maybe:offline-articles-changed';
export const OFFLINE_PRIVATE_DATA_CLEARED_EVENT =
  'feed-me-maybe:private-data-cleared';
export const PRIVATE_CACHE_NAMES: readonly string[] = [
  'feed-me-maybe-article-images-v1',
];

let operationQueue: Promise<void> = Promise.resolve();
let clearGeneration = 0;
let inFlightActivations = 0;
let inFlightClears = 0;
let latestRequestedScope: string | null = null;
let failedSignOutFence = false;

export function getClearGeneration(): number {
  return clearGeneration;
}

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
    recoveryArticles: Math.max(
      0,
      Math.floor(
        limits.recoveryArticles ?? DEFAULT_OFFLINE_LIMITS.recoveryArticles,
      ),
    ),
    digests: Math.max(
      0,
      Math.floor(limits.digests ?? DEFAULT_OFFLINE_LIMITS.digests),
    ),
  };
}

export function shouldSkipWaitingForUpgradedClients(options: {
  sourceClientId: string | null | undefined;
  reportedAssetPaths: unknown;
  currentBuildUrls: readonly string[] | null | undefined;
  verifiedClientIds: Set<string>;
  openWindowClientIds: readonly string[];
}): boolean {
  if (
    !options.sourceClientId ||
    !Array.isArray(options.currentBuildUrls) ||
    options.currentBuildUrls.length === 0 ||
    !Array.isArray(options.reportedAssetPaths) ||
    options.reportedAssetPaths.length === 0
  ) {
    return false;
  }

  const allowedBuildUrls = new Set(options.currentBuildUrls);
  const allAssetsMatchCurrentBuild = options.reportedAssetPaths.every(
    (assetPath) =>
      typeof assetPath === 'string' &&
      assetPath.startsWith('/_app/immutable/') &&
      allowedBuildUrls.has(assetPath),
  );
  if (!allAssetsMatchCurrentBuild) {
    options.verifiedClientIds.delete(options.sourceClientId);
    return false;
  }

  options.verifiedClientIds.add(options.sourceClientId);
  return (
    options.openWindowClientIds.length > 0 &&
    options.openWindowClientIds.every((clientId) =>
      options.verifiedClientIds.has(clientId),
    )
  );
}

export async function pruneImmutableChunkCache(options: {
  cacheStorage?: CacheStorage;
  isPrecachedUrl: (url: string) => boolean;
  currentBuildUrls?: readonly string[] | null;
}): Promise<number> {
  const storage =
    options.cacheStorage ?? (typeof caches !== 'undefined' ? caches : null);
  if (!storage) return 0;

  const cacheNames = await storage.keys();
  if (!cacheNames.includes(IMMUTABLE_CHUNKS_CACHE_NAME)) return 0;

  const allowedBuildUrls = Array.isArray(options.currentBuildUrls)
    ? new Set(options.currentBuildUrls)
    : null;
  const cache = await storage.open(IMMUTABLE_CHUNKS_CACHE_NAME);
  const requests = await cache.keys();
  let deleted = 0;
  let remaining = requests.length;

  await Promise.all(
    requests.map(async (request) => {
      const pathname = new URL(request.url).pathname;
      const isPrecached = options.isPrecachedUrl(request.url);
      const isStaleBuildChunk =
        allowedBuildUrls !== null && !allowedBuildUrls.has(pathname);
      if (isPrecached || isStaleBuildChunk) {
        if (await cache.delete(request)) {
          deleted += 1;
          remaining -= 1;
        }
      }
    }),
  );

  if (remaining <= 0) {
    await storage.delete(IMMUTABLE_CHUNKS_CACHE_NAME);
  }

  return deleted;
}

interface WebStorageLike {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): void;
}

interface BrowserStorageHost {
  window?: {
    dispatchEvent?: (event: Event) => boolean;
  };
  localStorage?: WebStorageLike;
  sessionStorage?: WebStorageLike;
}

function removeReaderWebStorageEntries(): void {
  const host = globalThis as unknown as BrowserStorageHost;

  try {
    host.localStorage?.removeItem(READING_PROGRESS_STORAGE_KEY);
    host.localStorage?.removeItem(SIDEBAR_OPEN_CATEGORIES_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in restricted contexts.
  }

  try {
    const sessionStore = host.sessionStorage;
    if (sessionStore) {
      sessionStore.removeItem(READER_QUEUE_STORAGE_KEY);
      const keysToRemove: string[] = [];
      for (let index = 0; index < sessionStore.length; index += 1) {
        const key = sessionStore.key(index);
        if (key?.startsWith(ARTICLE_LIST_SCROLL_KEY_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        sessionStore.removeItem(key);
      }
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
}

export function clearReaderWebStorage(): void {
  dispatchOfflineEvent(OFFLINE_PRIVATE_DATA_CLEARED_EVENT);
  removeReaderWebStorageEntries();
}

export async function clearPrivateCacheStorage(): Promise<void> {
  if (typeof caches === 'undefined') return;
  let keysError: unknown;
  let targets: readonly string[] = PRIVATE_CACHE_NAMES;
  if (typeof caches.keys === 'function') {
    try {
      const cacheNames = await caches.keys();
      targets = cacheNames.filter((name) => PRIVATE_CACHE_NAMES.includes(name));
    } catch (error) {
      keysError = error;
    }
  }
  const results = await Promise.allSettled(
    targets.map((name) => caches.delete(name)),
  );
  if (keysError !== undefined) {
    throw keysError;
  }
  const rejected = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (rejected) {
    throw rejected.reason;
  }
}

function postClearPrivateDataToWorker(): void {
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.serviceWorker?.controller
    ) {
      navigator.serviceWorker.controller.postMessage({
        type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA',
      });
    }
  } catch {
    // Ignore service worker postMessage errors.
  }
}

async function activateOfflineUserInternal(
  scope: string,
  expectedGeneration: number,
): Promise<string> {
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return scope;
  }
  const previousScope = await getMetaValue(ACTIVE_SCOPE_KEY);
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return scope;
  }

  let activeGeneration = expectedGeneration;

  // Account switches and re-activations after sign-out are hard privacy
  // boundaries. A single-origin PWA must not leave a prior account's data
  // available to the next one.
  if (previousScope !== undefined && previousScope !== scope) {
    clearGeneration += 1;
    activeGeneration = clearGeneration;
    try {
      await clearOfflineStores();
    } finally {
      clearReaderWebStorage();
      await clearPrivateCacheStorage().catch(() => undefined);
      postClearPrivateDataToWorker();
    }
    if (activeGeneration !== clearGeneration || inFlightClears > 0) {
      return scope;
    }
  }

  failedSignOutFence = false;
  if (previousScope !== scope) {
    await putMetaValue(ACTIVE_SCOPE_KEY, scope);
    if (activeGeneration !== clearGeneration || inFlightClears > 0) {
      return scope;
    }
    await putMetaValue('cache-version', OFFLINE_CACHE_VERSION);
  }
  return scope;
}

export async function activateOfflineUser(userScope: string): Promise<string> {
  const requestedScope = normalizeOfflineScope(userScope);
  if (
    latestRequestedScope !== null &&
    latestRequestedScope !== requestedScope
  ) {
    clearGeneration += 1;
  }
  latestRequestedScope = requestedScope;
  const expectedGeneration = clearGeneration;
  inFlightActivations += 1;
  try {
    return await serialize(() =>
      activateOfflineUserInternal(requestedScope, expectedGeneration),
    );
  } finally {
    inFlightActivations -= 1;
  }
}

async function resolveWritableScopeInternal(
  userScope: string,
  expectedGeneration = clearGeneration,
): Promise<string | null> {
  const scope = normalizeOfflineScope(userScope);
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return null;
  }
  if (
    inFlightActivations > 0 &&
    latestRequestedScope !== null &&
    latestRequestedScope !== scope
  ) {
    return null;
  }
  const currentActiveScope = await getMetaValue(ACTIVE_SCOPE_KEY);
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return null;
  }
  if (
    inFlightActivations > 0 &&
    latestRequestedScope !== null &&
    latestRequestedScope !== scope
  ) {
    return null;
  }
  if (currentActiveScope !== undefined && currentActiveScope !== scope) {
    return null;
  }
  if (currentActiveScope === undefined && failedSignOutFence) {
    return null;
  }
  if (currentActiveScope === undefined) {
    await putMetaValue(ACTIVE_SCOPE_KEY, scope);
    if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
      return null;
    }
    await putMetaValue('cache-version', OFFLINE_CACHE_VERSION);
  }
  return scope;
}

export async function resolveWritableScope(
  userScope: string,
  expectedGeneration = clearGeneration,
): Promise<string | null> {
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return null;
  }
  return serialize(() =>
    resolveWritableScopeInternal(userScope, expectedGeneration),
  );
}

export async function runFencedScopeWrite<T>(
  userScope: string,
  expectedGeneration: number,
  operation: (scope: string) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return { ok: false };
  }
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(
      userScope,
      expectedGeneration,
    );
    if (
      !scope ||
      expectedGeneration !== clearGeneration ||
      inFlightClears > 0
    ) {
      return { ok: false };
    }
    const value = await operation(scope);
    if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
      return { ok: false };
    }
    return { ok: true, value };
  });
}

function preserveArticleContent(
  incomingContent: string | null | undefined,
  previousContent: string | null | undefined,
  incomingBodyOrigin?: string | null,
  previousBodyOrigin?: string | null,
): string | null | undefined {
  if (typeof incomingContent === 'string' && incomingContent.length > 0) {
    if (incomingBodyOrigin === 'crawled') {
      return incomingContent;
    }
    if (
      previousBodyOrigin === 'crawled' &&
      typeof previousContent === 'string' &&
      previousContent.length > 0
    ) {
      return previousContent;
    }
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

function mergeDefinedArticleFields(
  previous: OfflineArticle | undefined,
  incoming: OfflineArticle,
): OfflineArticle {
  if (!previous) return { ...incoming };
  const merged: OfflineArticle = { ...previous };
  const target = merged as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) {
      target[key] = value;
    }
  }
  return merged;
}

function preserveHideReason(
  incoming: OfflineArticle,
  previous?: OfflineArticle,
): OfflineHideReason | null | undefined {
  const isHidden = Boolean(incoming.hidden ?? previous?.hidden);
  const isThumbsDown = Boolean(incoming.thumbs_down ?? previous?.thumbs_down);
  const isRejected = Boolean(incoming.rejected ?? previous?.rejected);

  if (!isHidden && !isThumbsDown && !isRejected) {
    return incoming.hide_reason !== undefined ||
      previous?.hide_reason !== undefined
      ? null
      : undefined;
  }
  if (isThumbsDown || isRejected) {
    return 'rejected';
  }
  if (isValidOfflineHideReason(incoming.hide_reason)) {
    return incoming.hide_reason;
  }
  if (isValidOfflineHideReason(previous?.hide_reason)) {
    return previous.hide_reason;
  }
  return incoming.hide_reason ?? previous?.hide_reason;
}

function mergeArticleWithPrevious(
  incoming: OfflineArticle,
  previous?: OfflineArticle,
  extra?: Partial<CachedArticle>,
): OfflineArticle & { syncedServerStateAt?: number | null } {
  const mergedFields = mergeDefinedArticleFields(previous, incoming);
  const withExtra = extra
    ? mergeDefinedArticleFields(mergedFields, extra as OfflineArticle)
    : mergedFields;
  const hideReason = preserveHideReason(withExtra, previous);
  const stateChangedAt =
    withExtra.state_changed_at !== undefined
      ? withExtra.state_changed_at
      : previous?.state_changed_at;
  const savedAt =
    withExtra.saved_at !== undefined
      ? withExtra.saved_at
      : incoming.saved_at !== undefined
        ? incoming.saved_at
        : previous?.saved_at;
  const previousSyncedAt = (previous as CachedArticle | undefined)
    ?.syncedServerStateAt;
  const syncedServerStateAt =
    extra && 'syncedServerStateAt' in extra
      ? extra.syncedServerStateAt
      : previousSyncedAt;
  return {
    ...withExtra,
    content: preserveArticleContent(
      incoming.content,
      previous?.content,
      incoming.body_origin,
      previous?.body_origin,
    ),
    ...(savedAt !== undefined ? { saved_at: savedAt } : {}),
    ...(hideReason !== undefined ? { hide_reason: hideReason } : {}),
    ...(stateChangedAt !== undefined
      ? { state_changed_at: stateChangedAt }
      : {}),
    ...(syncedServerStateAt !== undefined ? { syncedServerStateAt } : {}),
  };
}

function resolveSavedWatermarkStamp(
  saved: boolean,
  localOnly: boolean,
  previous: CachedArticle | undefined,
  incomingWatermark: number | null,
): number | null | undefined {
  if (!saved) {
    return previous?.syncedServerStateAt !== undefined ? null : undefined;
  }
  if (localOnly) {
    return previous?.syncedServerStateAt;
  }
  if (
    previous?.saved === true &&
    !previous.local_only &&
    typeof previous.syncedServerStateAt === 'number' &&
    Number.isFinite(previous.syncedServerStateAt)
  ) {
    return previous.syncedServerStateAt;
  }
  if (incomingWatermark !== null) {
    return incomingWatermark;
  }
  return previous?.syncedServerStateAt;
}

function makeCachedArticle(
  scope: string,
  article: OfflineArticle & { syncedServerStateAt?: number | null },
  previous?: CachedArticle,
  timestamp: number = now(),
): CachedArticle {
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
    (previous.external_url ?? null) !== (next.external_url ?? null) ||
    (previous.comments_url ?? null) !== (next.comments_url ?? null) ||
    previous.title !== next.title ||
    (previous.author ?? null) !== (next.author ?? null) ||
    (previous.summary ?? null) !== (next.summary ?? null) ||
    (previous.content ?? null) !== (next.content ?? null) ||
    (previous.body_origin ?? null) !== (next.body_origin ?? null) ||
    (previous.image_url ?? null) !== (next.image_url ?? null) ||
    (previous.categories ?? null) !== (next.categories ?? null) ||
    (previous.published_at ?? null) !== (next.published_at ?? null) ||
    (previous.fetched_at ?? null) !== (next.fetched_at ?? null) ||
    (previous.feed_id ?? null) !== (next.feed_id ?? null) ||
    (previous.feed_title ?? null) !== (next.feed_title ?? null) ||
    (previous.feed_url ?? null) !== (next.feed_url ?? null) ||
    (previous.feed_site_url ?? null) !== (next.feed_site_url ?? null) ||
    (previous.feed_category ?? null) !== (next.feed_category ?? null) ||
    (previous.feed_open_mode ?? null) !== (next.feed_open_mode ?? null) ||
    (previous.feed_enabled ?? null) !== (next.feed_enabled ?? null) ||
    (previous.cleared_at ?? null) !== (next.cleared_at ?? null) ||
    Boolean(previous.read) !== Boolean(next.read) ||
    Boolean(previous.saved) !== Boolean(next.saved) ||
    (previous.saved_at ?? null) !== (next.saved_at ?? null) ||
    Boolean(previous.hidden) !== Boolean(next.hidden) ||
    Boolean(previous.rejected) !== Boolean(next.rejected) ||
    Boolean(previous.thumbs_up) !== Boolean(next.thumbs_up) ||
    Boolean(previous.thumbs_down) !== Boolean(next.thumbs_down) ||
    (previous.hide_reason ?? null) !== (next.hide_reason ?? null) ||
    (previous.state_changed_at ?? null) !== (next.state_changed_at ?? null) ||
    (previous.heuristic_score ?? null) !== (next.heuristic_score ?? null) ||
    (previous.combined_score ?? null) !== (next.combined_score ?? null) ||
    (previous.offline_rank_score ?? null) !==
      (next.offline_rank_score ?? null) ||
    Boolean(previous.local_only) !== Boolean(next.local_only) ||
    (previous.syncedServerStateAt ?? null) !==
      (next.syncedServerStateAt ?? null)
  );
}

function normalizeArticleFlags<T extends OfflineArticle>(article: T): T {
  const hidden = Boolean(article.hidden);
  const thumbsDown = Boolean(article.thumbs_down);
  const rejected = Boolean(article.rejected);
  const hasHideReason = article.hide_reason !== undefined;
  const normalizedHideReason: OfflineHideReason | null =
    !hidden && !thumbsDown && !rejected
      ? null
      : thumbsDown || rejected
        ? 'rejected'
        : isValidOfflineHideReason(article.hide_reason)
          ? article.hide_reason
          : null;

  return {
    ...article,
    ...(article.feed_enabled !== undefined && article.feed_enabled !== null
      ? { feed_enabled: Boolean(article.feed_enabled) }
      : {}),
    ...(article.rejected !== undefined && article.rejected !== null
      ? { rejected }
      : {}),
    ...(hasHideReason ? { hide_reason: normalizedHideReason } : {}),
    read: Boolean(article.read),
    saved: Boolean(article.saved),
    hidden,
    thumbs_up: Boolean(article.thumbs_up),
    thumbs_down: thumbsDown,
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

function compareCachedArticlesBySort(
  a: CachedArticle,
  b: CachedArticle,
  sort: OfflineArticleSort,
): number {
  if (sort === 'newest') {
    const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
    const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
    return (
      bDate - aDate || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)
    );
  }
  if (sort === 'oldest') {
    const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
    const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
    return (
      aDate - bDate || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id)
    );
  }
  return sortArticles(a, b);
}

function isActiveOutboxMutation(mutation: OfflineMutation): boolean {
  return (
    mutation.state === 'pending' ||
    mutation.state === 'processing' ||
    (mutation.state === 'blocked' && mutation.blockedStatus === 401)
  );
}

function buildActiveMutationsByArticleId(
  scope: string,
  mutations: OfflineMutation[],
): Map<string, OfflineMutation[]> {
  const byArticleId = new Map<string, OfflineMutation[]>();
  const active = mutations
    .filter(
      (mutation) =>
        mutation.scope === scope && isActiveOutboxMutation(mutation),
    )
    .sort((a, b) => a.sequence - b.sequence);
  for (const mutation of active) {
    const bucket = byArticleId.get(mutation.articleId);
    if (bucket) {
      bucket.push(mutation);
    } else {
      byArticleId.set(mutation.articleId, [mutation]);
    }
  }
  return byArticleId;
}

function applyPendingIntentFromIndex<T extends OfflineArticle>(
  article: T,
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
): T {
  const articleMutations = activeByArticleId.get(article.id);
  if (!articleMutations || articleMutations.length === 0) {
    return article;
  }
  return articleMutations.reduce(
    (current, mutation) => applyMutationToArticle(current, mutation.type) as T,
    article,
  );
}

function isCachedRecoveryCandidate(article: CachedArticle): boolean {
  return (
    article.cleared_at == null &&
    (article.hidden === true ||
      article.thumbs_down === true ||
      article.rejected === true)
  );
}

function sortRecoveryArticles(a: CachedArticle, b: CachedArticle): number {
  const aActionable = resolveOfflineHideReason(a) !== 'hide_on_open' ? 1 : 0;
  const bActionable = resolveOfflineHideReason(b) !== 'hide_on_open' ? 1 : 0;
  if (aActionable !== bActionable) return bActionable - aActionable;
  if (a.state_changed_at != null || b.state_changed_at != null) {
    const aState =
      a.state_changed_at ?? a.published_at ?? a.fetched_at ?? a.updatedAt;
    const bState =
      b.state_changed_at ?? b.published_at ?? b.fetched_at ?? b.updatedAt;
    if (bState !== aState) return bState - aState;
    return b.id.localeCompare(a.id);
  }
  return sortArticles(a, b);
}

function sortSavedArticles(a: CachedArticle, b: CachedArticle): number {
  const aSavedAt = a.saved_at ?? a.published_at ?? a.fetched_at;
  const bSavedAt = b.saved_at ?? b.published_at ?? b.fetched_at;
  if (
    typeof aSavedAt === 'number' &&
    typeof bSavedAt === 'number' &&
    aSavedAt !== bSavedAt
  ) {
    return bSavedAt - aSavedAt;
  }
  if (typeof aSavedAt === 'number' && typeof bSavedAt !== 'number') return -1;
  if (typeof bSavedAt === 'number' && typeof aSavedAt !== 'number') return 1;
  return b.updatedAt - a.updatedAt || b.id.localeCompare(a.id);
}

function trimArticles(
  records: CachedArticle[],
  limits: ReturnType<typeof normalizeLimits>,
  protectedSavedKeys: Set<string> = new Set(),
  pendingArticleKeys: Set<string> = new Set(),
  pendingVisibleKeys: Set<string> = pendingArticleKeys,
): CachedArticle[] {
  const savedArticles = records
    .filter((article) => article.saved === true)
    .sort(sortSavedArticles);
  const protectedSaved = savedArticles
    .filter((article) => protectedSavedKeys.has(article.key))
    .slice(0, limits.savedArticles);
  const otherSaved = savedArticles
    .filter((article) => !protectedSavedKeys.has(article.key))
    .slice(0, Math.max(0, limits.savedArticles - protectedSaved.length));
  const saved = [...protectedSaved, ...otherSaved];
  const nonSaved = records.filter((article) => article.saved !== true);
  const recoveryPool = nonSaved.filter(isCachedRecoveryCandidate);
  const protectedRecovery = recoveryPool
    .filter((article) => pendingArticleKeys.has(article.key))
    .sort(sortRecoveryArticles)
    .slice(0, limits.recoveryArticles);
  const restRecovery = recoveryPool
    .filter((article) => !pendingArticleKeys.has(article.key))
    .sort(sortRecoveryArticles)
    .slice(0, Math.max(0, limits.recoveryArticles - protectedRecovery.length));
  const recoveryCandidates = [...protectedRecovery, ...restRecovery];

  const visiblePool = nonSaved.filter(
    (article) => !isCachedRecoveryCandidate(article),
  );
  const protectedVisible = visiblePool
    .filter((article) => pendingVisibleKeys.has(article.key))
    .sort(sortArticles)
    .slice(0, limits.articles);
  const remainingVisible = visiblePool.filter(
    (article) => !pendingVisibleKeys.has(article.key),
  );
  const unreadVisible = remainingVisible
    .filter((article) => !article.read && matchesOfflineVisibility(article))
    .sort(sortArticles);
  const restVisible = remainingVisible
    .filter((article) => article.read || !matchesOfflineVisibility(article))
    .sort(sortArticles);
  const recent = [...protectedVisible, ...unreadVisible, ...restVisible].slice(
    0,
    limits.articles,
  );
  return [...saved, ...recent, ...recoveryCandidates];
}

function getPendingSaveArticleIds(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  const latestByArticle = new Map<string, OfflineMutation>();
  for (const mutation of mutations
    .filter(
      (candidate) =>
        candidate.scope === scope &&
        isActiveOutboxMutation(candidate) &&
        (candidate.type === 'save' || candidate.type === 'unsave'),
    )
    .sort((a, b) => a.sequence - b.sequence)) {
    latestByArticle.set(mutation.articleId, mutation);
  }
  return new Set(
    [...latestByArticle.values()]
      .filter((mutation) => mutation.type === 'save')
      .map((mutation) => mutation.articleId),
  );
}

function getPendingSaveKeys(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  return new Set(
    [...getPendingSaveArticleIds(scope, mutations)].map((articleId) =>
      scopedKey(scope, articleId),
    ),
  );
}

function getPendingArticleKeys(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  return new Set(
    mutations
      .filter(
        (mutation) =>
          mutation.scope === scope && isActiveOutboxMutation(mutation),
      )
      .map((mutation) => scopedKey(scope, mutation.articleId)),
  );
}

function getPendingVisibleArticleKeys(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  return new Set(
    mutations
      .filter(
        (mutation) =>
          mutation.scope === scope &&
          isActiveOutboxMutation(mutation) &&
          mutation.type !== 'restore',
      )
      .map((mutation) => scopedKey(scope, mutation.articleId)),
  );
}

function getFailedSaveArticleIds(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  return new Set(
    mutations
      .filter(
        (mutation) =>
          mutation.scope === scope &&
          mutation.type === 'save' &&
          !isActiveOutboxMutation(mutation),
      )
      .map((mutation) => mutation.articleId),
  );
}

function getProtectedSavedKeys(
  existing: CachedArticle[],
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
  pendingSaveKeys: Set<string>,
  failedSaveIds: ReadonlySet<string> = new Set(),
): Set<string> {
  const protectedKeys = new Set(pendingSaveKeys);
  for (const article of existing) {
    if (article.local_only !== true) continue;
    if (failedSaveIds.has(article.id) && !pendingSaveKeys.has(article.key)) {
      continue;
    }
    const resolved = applyPendingIntentFromIndex(article, activeByArticleId);
    if (resolved.saved === true) {
      protectedKeys.add(article.key);
    }
  }
  return protectedKeys;
}

export async function getProtectedSavedState(
  userScope: string,
): Promise<ProtectedSavedState> {
  const scope = normalizeOfflineScope(userScope);
  const existing = await getScopedArticles(scope);
  const pending = await getAllRecords<OfflineMutation>('outbox');
  const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
  const pendingSaveIds = getPendingSaveArticleIds(scope, pending);
  const failedSaveIds = getFailedSaveArticleIds(scope, pending);
  const unsavedIds = new Set<string>();
  for (const [articleId, mutations] of activeByArticleId) {
    const lastSaveGroup = [...mutations]
      .reverse()
      .find((item) => item.type === 'save' || item.type === 'unsave');
    if (lastSaveGroup?.type === 'unsave') {
      unsavedIds.add(articleId);
    }
  }
  const protectedIds = new Set<string>(pendingSaveIds);
  const protectedArticles: CachedArticle[] = [];
  for (const article of existing) {
    const resolved = applyPendingIntentFromIndex(article, activeByArticleId);
    const isProtectedLocal =
      article.local_only === true && !failedSaveIds.has(article.id);
    if (
      resolved.saved === true &&
      (pendingSaveIds.has(article.id) || isProtectedLocal) &&
      !unsavedIds.has(article.id)
    ) {
      protectedIds.add(article.id);
      protectedArticles.push(
        makeCachedArticle(
          scope,
          { ...resolved, saved: true, local_only: true },
          article,
          article.updatedAt,
        ),
      );
    }
  }
  protectedArticles.sort(sortSavedArticles);
  return {
    protectedIds,
    unsavedIds,
    protectedArticles,
    protectedSavedArticles: protectedArticles,
    pendingUnsaveIds: [...unsavedIds],
  };
}

function dispatchOfflineEvent(type: string): void {
  if (
    'ServiceWorkerGlobalScope' in globalThis ||
    typeof CustomEvent !== 'function'
  ) {
    return;
  }
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent(type));
  }
  const browserWindow = (
    globalThis as { window?: { dispatchEvent?: (event: Event) => boolean } }
  ).window;
  if (
    browserWindow &&
    browserWindow !== (globalThis as unknown) &&
    typeof browserWindow.dispatchEvent === 'function'
  ) {
    browserWindow.dispatchEvent(new CustomEvent(type));
  }
}

function notifyOfflineArticlesChanged(): void {
  dispatchOfflineEvent(OFFLINE_ARTICLES_CHANGED_EVENT);
}

function dispatchOutboxReplay(): void {
  dispatchOfflineEvent('feed-me-maybe:replay-outbox');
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
  if (changedRecords.length > 0 || deleteKeys.length > 0) {
    notifyOfflineArticlesChanged();
  }
}

function createOfflineId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

export async function getServerStateWatermark(
  userScope: string,
): Promise<number | null> {
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const activeScope = await getMetaValue(ACTIVE_SCOPE_KEY);
    if (activeScope !== undefined && activeScope !== scope) return null;
    const value = await getMetaValue(`server-state-at:${scope}`);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  });
}

export async function advanceServerStateWatermark(
  userScope: string,
  serverStateAt: number,
): Promise<void> {
  if (!Number.isFinite(serverStateAt) || serverStateAt < 0) return;
  const generation = clearGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const key = `server-state-at:${scope}`;
    const normalized = Math.floor(serverStateAt);
    const prevValue = await getMetaValue(key);
    if (generation !== clearGeneration) return;
    const previous =
      typeof prevValue === 'number' && Number.isFinite(prevValue)
        ? prevValue
        : null;
    if (previous === null || normalized > previous) {
      await putMetaValue(key, normalized);
    }
  });
}

export async function recordServerMutationWatermark(
  userScope: string,
  previousServerStateAt?: number | null,
  nextServerStateAt?: number | null,
  expectedGeneration = clearGeneration,
): Promise<boolean> {
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return false;
  }
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(
      userScope,
      expectedGeneration,
    );
    if (!scope || expectedGeneration !== clearGeneration) return false;
    const watermarkKey = `server-state-at:${scope}`;
    const save404Key = `save-404-rollback:${scope}`;
    const restoredAtKey = `rollback-restored-at:${scope}`;
    const prevValue = await getMetaValue(watermarkKey);
    if (expectedGeneration !== clearGeneration) return false;
    const storedWatermark =
      typeof prevValue === 'number' && Number.isFinite(prevValue)
        ? prevValue
        : null;

    const normalizedPrev =
      typeof previousServerStateAt === 'number' &&
      Number.isFinite(previousServerStateAt) &&
      previousServerStateAt >= 0
        ? Math.floor(previousServerStateAt)
        : null;
    const normalizedNext =
      typeof nextServerStateAt === 'number' &&
      Number.isFinite(nextServerStateAt) &&
      nextServerStateAt >= 0
        ? Math.floor(nextServerStateAt)
        : null;

    const observedPreWrite = normalizedPrev ?? normalizedNext;
    let rollbackDetected = false;
    if (
      observedPreWrite !== null &&
      storedWatermark !== null &&
      observedPreWrite < storedWatermark
    ) {
      rollbackDetected = true;
      await putMetaValue(save404Key, 1);
      const existingRestored = await getMetaValue(restoredAtKey);
      if (expectedGeneration !== clearGeneration) return false;
      const nextRestored =
        typeof existingRestored === 'number' &&
        Number.isFinite(existingRestored) &&
        existingRestored >= 0
          ? Math.min(existingRestored, observedPreWrite)
          : observedPreWrite;
      await putMetaValue(restoredAtKey, nextRestored);
    }

    if (normalizedNext !== null && expectedGeneration === clearGeneration) {
      if (
        rollbackDetected ||
        storedWatermark === null ||
        normalizedNext > storedWatermark
      ) {
        await putMetaValue(watermarkKey, normalizedNext);
      }
    }
    return rollbackDetected;
  });
}

interface WatermarkEvaluation {
  isRollback: boolean;
  restoredWatermark: number | null;
  previousWatermark: number | null;
  incomingWatermark: number | null;
}

async function evaluateServerWatermark(
  scope: string,
  serverStateAt: number | null | undefined,
  expectedGeneration: number,
): Promise<WatermarkEvaluation> {
  const watermarkKey = `server-state-at:${scope}`;
  const save404Key = `save-404-rollback:${scope}`;
  const restoredAtKey = `rollback-restored-at:${scope}`;
  const prevValue = await getMetaValue(watermarkKey);
  const prevWatermark =
    typeof prevValue === 'number' && Number.isFinite(prevValue)
      ? prevValue
      : null;
  const save404Rollback = (await getMetaValue(save404Key)) === 1;
  const rawLatchedRestored = await getMetaValue(restoredAtKey);
  const latchedRestoredAt =
    typeof rawLatchedRestored === 'number' &&
    Number.isFinite(rawLatchedRestored) &&
    rawLatchedRestored >= 0
      ? Math.floor(rawLatchedRestored)
      : null;

  const hasIncoming =
    typeof serverStateAt === 'number' &&
    Number.isFinite(serverStateAt) &&
    serverStateAt >= 0;
  const normalizedIncoming = hasIncoming ? Math.floor(serverStateAt) : null;
  const regressed =
    normalizedIncoming !== null &&
    prevWatermark !== null &&
    normalizedIncoming < prevWatermark;
  const isRollback = regressed || save404Rollback || latchedRestoredAt !== null;

  const restoredWatermark =
    latchedRestoredAt !== null
      ? normalizedIncoming !== null
        ? Math.min(latchedRestoredAt, normalizedIncoming)
        : latchedRestoredAt
      : normalizedIncoming;

  if (expectedGeneration !== clearGeneration) {
    return {
      isRollback: false,
      restoredWatermark: null,
      previousWatermark: prevWatermark,
      incomingWatermark: normalizedIncoming,
    };
  }
  if (save404Rollback) {
    await putMetaValue(save404Key, 0);
  }
  if (latchedRestoredAt !== null && expectedGeneration === clearGeneration) {
    await putMetaValue(restoredAtKey, -1);
  }
  if (normalizedIncoming !== null && expectedGeneration === clearGeneration) {
    await putMetaValue(watermarkKey, normalizedIncoming);
  }
  return {
    isRollback,
    restoredWatermark: isRollback ? restoredWatermark : null,
    previousWatermark: prevWatermark,
    incomingWatermark: normalizedIncoming,
  };
}

function isPostBackupSavedArticle(
  article: CachedArticle,
  restoredWatermark: number | null,
  previousWatermark: number | null,
): boolean {
  if (restoredWatermark === null) {
    return true;
  }
  if (
    typeof article.saved_at === 'number' &&
    Number.isFinite(article.saved_at)
  ) {
    return article.saved_at > restoredWatermark;
  }
  if (
    typeof article.syncedServerStateAt === 'number' &&
    Number.isFinite(article.syncedServerStateAt)
  ) {
    return article.syncedServerStateAt > restoredWatermark;
  }
  if (previousWatermark !== null) {
    return previousWatermark > restoredWatermark;
  }
  return true;
}

async function requeueRollbackSaves(
  scope: string,
  existing: CachedArticle[],
  pending: OfflineMutation[],
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
  pendingSaveKeys: Set<string>,
  failedSaveIds: ReadonlySet<string>,
  serverSavedIds: Set<string>,
  maxSaved: number,
  restoredWatermark: number | null,
  previousWatermark: number | null,
  expectedGeneration: number,
): Promise<boolean> {
  const candidates = existing
    .map((article) => ({
      article,
      resolved: applyPendingIntentFromIndex(article, activeByArticleId),
    }))
    .filter(
      ({ article, resolved }) =>
        resolved.saved === true &&
        !serverSavedIds.has(article.id) &&
        !pendingSaveKeys.has(article.key) &&
        !failedSaveIds.has(article.id) &&
        isPostBackupSavedArticle(article, restoredWatermark, previousWatermark),
    )
    .sort((a, b) => sortSavedArticles(a.article, b.article))
    .slice(0, Math.max(0, maxSaved - pendingSaveKeys.size));

  if (candidates.length === 0) return false;

  const scopedPending = pending.filter((mutation) => mutation.scope === scope);
  let nextSequence = Math.max(
    Number((await getMetaValue(`outbox-sequence:${scope}`)) || 0),
    0,
    ...scopedPending.map((mutation) => mutation.sequence),
  );
  if (expectedGeneration !== clearGeneration) return false;
  const timestamp = now();
  const additions: OfflineMutation[] = [];

  for (const { article } of candidates) {
    nextSequence += 1;
    const saveMutation: OfflineMutation = {
      id: createOfflineId('offline-mutation'),
      idempotencyKey: createOfflineId('offline-idempotency'),
      scope,
      articleId: article.id,
      type: 'save',
      dedupeKey: mutationDedupeKey(article.id, 'save'),
      sequence: nextSequence,
      queuedAt: timestamp,
      attempts: 0,
      nextAttemptAt: timestamp,
      state: 'pending',
    };
    additions.push(saveMutation);
    pending.push(saveMutation);
    pendingSaveKeys.add(article.key);
  }

  await putRecords('outbox', additions);
  if (expectedGeneration === clearGeneration) {
    await putMetaValue(`outbox-sequence:${scope}`, nextSequence);
  }
  return true;
}

async function wakeRegeneratedSaves(
  scope: string,
  pending: OfflineMutation[],
  incomingIds: Set<string>,
  expectedGeneration: number,
): Promise<boolean> {
  if (incomingIds.size === 0 || expectedGeneration !== clearGeneration) {
    return false;
  }
  const timestamp = now();
  const woken: OfflineMutation[] = [];
  for (let i = 0; i < pending.length; i += 1) {
    const mutation = pending[i];
    if (
      mutation.scope === scope &&
      mutation.type === 'save' &&
      mutation.state === 'pending' &&
      mutation.blockedStatus === 404 &&
      incomingIds.has(mutation.articleId)
    ) {
      const updated: OfflineMutation = {
        ...mutation,
        attempts: 0,
        blockedStatus: undefined,
        nextAttemptAt: timestamp,
        lastError: undefined,
      };
      pending[i] = updated;
      woken.push(updated);
    }
  }
  if (woken.length === 0 || expectedGeneration !== clearGeneration) {
    return false;
  }
  await putRecords('outbox', woken);
  return true;
}

export async function cacheArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  const generation = clearGeneration;
  let shouldReplay = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const incomingIds = new Set(
      articles
        .filter((article) => article.id && !article.local_only)
        .map((article) => article.id),
    );
    shouldReplay = await wakeRegeneratedSaves(
      scope,
      pending,
      incomingIds,
      generation,
    );
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const failedSaveIds = getFailedSaveArticleIds(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
      failedSaveIds,
    );
    const merged = new Map(existing.map((article) => [article.key, article]));
    for (const article of articles) {
      if (article.id) {
        const key = scopedKey(scope, article.id);
        const previous = merged.get(key);
        const incomingRecord = article as OfflineArticle & {
          syncedServerStateAt?: number | null;
        };
        const withLocalIntent = applyPendingIntentFromIndex(
          mergeArticleWithPrevious(article, previous, {
            local_only: article.local_only ?? false,
            ...(incomingRecord.syncedServerStateAt !== undefined
              ? { syncedServerStateAt: incomingRecord.syncedServerStateAt }
              : {}),
          }),
          activeByArticleId,
        );
        merged.set(
          key,
          makeCachedArticle(scope, withLocalIntent, previous, timestamp),
        );
      }
    }
    const kept = trimArticles(
      [...merged.values()],
      normalizeLimits(limits),
      protectedSavedKeys,
      getPendingArticleKeys(scope, pending),
      getPendingVisibleArticleKeys(scope, pending),
    );
    if (generation !== clearGeneration) return;
    await commitArticleChanges(existing, kept);
  });
  if (shouldReplay && generation === clearGeneration) dispatchOutboxReplay();
}

export async function cacheSavedArticles(
  userScope: string,
  articles: OfflineArticle[],
  options: CacheSavedArticlesOptions = {},
  legacyOptions: { serverStateAt?: number | null } = {},
): Promise<void> {
  if (
    hasSyntheticOfflineFallback(options) ||
    (typeof options.snapshotAt === 'number' && options.snapshotAt <= 0)
  ) {
    return;
  }
  const isPartial =
    options.partial === true ||
    (typeof options.page === 'number' && options.page > 1) ||
    options.hasMore === true ||
    (typeof options.totalPages === 'number' && options.totalPages > 1) ||
    (typeof options.totalArticles === 'number' &&
      options.totalArticles > articles.length);
  if (isPartial) {
    await cacheArticles(
      userScope,
      articles.map((article) => ({ ...article, saved: true })),
      options,
    );
    return;
  }

  const serverStateAt = options.serverStateAt ?? legacyOptions.serverStateAt;
  const generation = clearGeneration;
  let shouldReplay = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;

    const normalizedLimits = normalizeLimits(options);
    const watermarkEval = await evaluateServerWatermark(
      scope,
      serverStateAt,
      generation,
    );
    if (generation !== clearGeneration) return;

    if (
      typeof options.snapshotAt === 'number' &&
      Number.isFinite(options.snapshotAt) &&
      options.snapshotAt > 0
    ) {
      const savedSnapshotKey = `last-saved-snapshot-at:${scope}`;
      const prevSavedAt = await getMetaValue(savedSnapshotKey);
      if (generation !== clearGeneration) return;
      if (
        !watermarkEval.isRollback &&
        typeof prevSavedAt === 'number' &&
        Number.isFinite(prevSavedAt) &&
        options.snapshotAt < prevSavedAt
      ) {
        return;
      }
      await putMetaValue(savedSnapshotKey, Math.floor(options.snapshotAt));
    } else if (watermarkEval.isRollback) {
      await putMetaValue(`last-saved-snapshot-at:${scope}`, 0);
    }

    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const initialActiveByArticleId = buildActiveMutationsByArticleId(
      scope,
      pending,
    );
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const failedSaveIds = getFailedSaveArticleIds(scope, pending);
    const incomingIds = new Set(articles.map((article) => article.id));
    const requeued = watermarkEval.isRollback
      ? await requeueRollbackSaves(
          scope,
          existing,
          pending,
          initialActiveByArticleId,
          pendingSaveKeys,
          failedSaveIds,
          incomingIds,
          normalizedLimits.savedArticles,
          watermarkEval.restoredWatermark,
          watermarkEval.previousWatermark,
          generation,
        )
      : false;
    const woken = await wakeRegeneratedSaves(
      scope,
      pending,
      incomingIds,
      generation,
    );
    shouldReplay = requeued || woken;

    const activeByArticleId =
      requeued || woken
        ? buildActiveMutationsByArticleId(scope, pending)
        : initialActiveByArticleId;
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
      failedSaveIds,
    );

    const retained = existing
      .map((article) => {
        const resolved = applyPendingIntentFromIndex(
          article,
          activeByArticleId,
        );
        const isUnconfirmedSave =
          resolved.saved === true && !incomingIds.has(article.id);
        return makeCachedArticle(
          scope,
          {
            ...resolved,
            ...(isUnconfirmedSave ? { local_only: true } : {}),
            ...(resolved.saved !== true &&
            article.syncedServerStateAt !== undefined
              ? { syncedServerStateAt: null }
              : {}),
          },
          article,
          timestamp,
        );
      })
      .filter(
        (article) =>
          article.saved !== true ||
          incomingIds.has(article.id) ||
          protectedSavedKeys.has(article.key),
      );
    const merged = new Map(retained.map((article) => [article.key, article]));
    const incoming = articles.map((article) => {
      const key = scopedKey(scope, article.id);
      const previous = merged.get(key);
      const syncedStamp = resolveSavedWatermarkStamp(
        true,
        false,
        previous,
        watermarkEval.incomingWatermark,
      );
      const withLocalIntent = applyPendingIntentFromIndex(
        mergeArticleWithPrevious(article, previous, {
          local_only: false,
          saved: true,
          ...(syncedStamp !== undefined
            ? { syncedServerStateAt: syncedStamp }
            : {}),
        }),
        activeByArticleId,
      );
      return makeCachedArticle(scope, withLocalIntent, previous, timestamp);
    });
    for (const article of incoming) merged.set(article.key, article);
    const kept = trimArticles(
      [...merged.values()],
      normalizedLimits,
      protectedSavedKeys,
      getPendingArticleKeys(scope, pending),
      getPendingVisibleArticleKeys(scope, pending),
    );
    if (generation !== clearGeneration) return;
    await commitArticleChanges(existing, kept);
  });
  if (shouldReplay && generation === clearGeneration) dispatchOutboxReplay();
}

export async function getCachedArticles(
  userScope: string,
  options: GetCachedArticlesOptions = {},
): Promise<CachedArticle[]> {
  const scope = normalizeOfflineScope(userScope);
  const category = options.category?.trim().toLowerCase() || '';
  const sort = options.sort ?? 'ranked';
  const articles = (await getScopedArticles(scope))
    .filter((article) => {
      if (options.savedOnly && article.saved !== true) return false;
      if (
        options.visibleOnly &&
        !options.savedOnly &&
        !matchesOfflineVisibility(article)
      ) {
        return false;
      }
      if (options.unreadOnly && article.read === true) return false;
      if (options.feedId && article.feed_id !== options.feedId) return false;
      if (category) {
        const articleCategory =
          article.feed_category?.trim().toLowerCase() ||
          (article.feed_id
            ? options.feedCategoryById?.[article.feed_id]
                ?.trim()
                .toLowerCase() || ''
            : '');
        if (articleCategory !== category) return false;
      }
      return true;
    })
    .sort((a, b) => compareCachedArticlesBySort(a, b, sort));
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

export async function reconcileArticlesWithOfflineState<
  T extends OfflineArticle,
>(
  userScope: string,
  articles: T[],
  options: {
    savedOnly?: boolean;
    unreadOnly?: boolean;
    visibleOnly?: boolean;
    includeRetainedSaved?: boolean;
    isFullSavedSnapshot?: boolean;
    snapshotAt?: number | null;
  } = {},
): Promise<T[]> {
  const scope = normalizeOfflineScope(userScope);
  const cachedArticles = await getScopedArticles(scope);
  const pending = (await getAllRecords<OfflineMutation>('outbox')).filter(
    (mutation) => mutation.scope === scope,
  );
  const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
  const cachedById = new Map(cachedArticles.map((item) => [item.id, item]));
  const pendingSaveIds = getPendingSaveArticleIds(scope, pending);
  const failedSaveIds = getFailedSaveArticleIds(scope, pending);
  const serverIds = new Set(
    articles.filter((item) => !item.local_only).map((item) => item.id),
  );

  const reconciled: T[] = [];
  const seenIds = new Set<string>();

  for (const article of articles) {
    if (!article.id || seenIds.has(article.id)) continue;
    if (article.local_only && options.includeRetainedSaved) {
      continue;
    }
    const cached = cachedById.get(article.id);
    const preserveRollbackLocalOnly =
      Boolean(cached?.local_only) &&
      typeof options.snapshotAt === 'number' &&
      options.snapshotAt > 0 &&
      (cached?.updatedAt ?? 0) > options.snapshotAt;
    const resolved = applyPendingIntentFromIndex(
      normalizeArticleFlags(
        mergeArticleWithPrevious(article, cached, {
          local_only: Boolean(article.local_only) || preserveRollbackLocalOnly,
        }),
      ),
      activeByArticleId,
    ) as unknown as T;
    if (options.savedOnly && !resolved.saved) continue;
    if (options.unreadOnly && Boolean(resolved.read)) continue;
    if (options.visibleOnly && !matchesOfflineVisibility(resolved)) continue;
    seenIds.add(resolved.id);
    reconciled.push(resolved);
  }

  if (options.includeRetainedSaved) {
    const retained = cachedArticles
      .sort(sortSavedArticles)
      .map((item) => ({
        original: item,
        resolved: applyPendingIntentFromIndex(item, activeByArticleId),
      }))
      .filter(
        ({ original, resolved }) =>
          resolved.saved === true &&
          !serverIds.has(resolved.id) &&
          !seenIds.has(resolved.id) &&
          !(
            failedSaveIds.has(resolved.id) && !pendingSaveIds.has(resolved.id)
          ) &&
          (options.isFullSavedSnapshot
            ? true
            : Boolean(original.local_only) || pendingSaveIds.has(resolved.id)),
      )
      .map(
        ({ resolved }) => ({ ...resolved, local_only: true }) as unknown as T,
      );

    for (const item of retained) {
      seenIds.add(item.id);
      reconciled.push(item);
    }
  }

  return reconciled;
}

const OFFLINE_DIGEST_SUMMARY_MAX_CHARS = 300;

type DigestPayloadRecord = Record<string, OfflineJsonValue>;

function asObjectRecord(value: unknown): DigestPayloadRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as DigestPayloadRecord;
}

function cloneOfflineJsonValue(value: OfflineJsonValue): OfflineJsonValue {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneOfflineJsonValue(item));
  }
  const copy: DigestPayloadRecord = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = cloneOfflineJsonValue(entry);
  }
  return copy;
}

function clipDigestArticleSummary(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (text.length <= OFFLINE_DIGEST_SUMMARY_MAX_CHARS) return text;
  return `${text.slice(0, OFFLINE_DIGEST_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
}

function boundDigestArticleRecord(
  article: DigestPayloadRecord,
): DigestPayloadRecord {
  const next: DigestPayloadRecord = {};
  for (const [key, value] of Object.entries(article)) {
    if (key === 'content') continue;
    if (key === 'summary') {
      next.summary = clipDigestArticleSummary(value);
      continue;
    }
    next[key] = cloneOfflineJsonValue(value);
  }
  return next;
}

function getDigestArticleScore(article: DigestPayloadRecord): number {
  for (const key of ['rank_score', 'offline_rank_score']) {
    const raw = article[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  }
  const combined = article.combined_score;
  if (
    typeof combined === 'number' &&
    Number.isFinite(combined) &&
    combined > 0
  ) {
    return combined;
  }
  const heuristic = article.heuristic_score;
  if (typeof heuristic === 'number' && Number.isFinite(heuristic)) {
    return heuristic;
  }
  return -Infinity;
}

function isDigestPayloadEmpty(payload: OfflineJsonValue): boolean {
  const record = asObjectRecord(payload);
  if (!record) return true;
  if (record.synthesisStatus === 'empty') return true;
  if (typeof record.totalArticles === 'number' && record.totalArticles <= 0) {
    return true;
  }
  if (Array.isArray(record.allArticles) && record.allArticles.length === 0) {
    const topStories = Array.isArray(record.topStories)
      ? record.topStories
      : [];
    const briefing = asObjectRecord(record.briefing);
    const topSignal = Array.isArray(briefing?.topSignal)
      ? briefing.topSignal
      : [];
    if (topStories.length === 0 && topSignal.length === 0) return true;
  }
  return false;
}

function isAiDigestPayload(payload: OfflineJsonValue): boolean {
  const record = asObjectRecord(payload);
  if (!record) return false;
  return record.aiGenerated === true || record.synthesisStatus === 'ai';
}

function isAiDigestRecord(item: Pick<CachedDigest, 'payload'>): boolean {
  return isAiDigestPayload(item.payload);
}

function getDigestWindowDays(payload: OfflineJsonValue): number | null {
  const record = asObjectRecord(payload);
  const days = record?.windowDays;
  return typeof days === 'number' && Number.isFinite(days) ? days : null;
}

function boundStoryArray(
  stories: unknown,
  referencedIds: Set<string>,
  referencedArticles: Map<string, DigestPayloadRecord>,
): OfflineJsonValue[] | undefined {
  if (!Array.isArray(stories)) return undefined;
  return stories.map((entry) => {
    const story = asObjectRecord(entry);
    if (!story) return cloneOfflineJsonValue(entry as OfflineJsonValue);
    const nextStory: DigestPayloadRecord = {};
    for (const [key, value] of Object.entries(story)) {
      if (key === 'article') continue;
      nextStory[key] = cloneOfflineJsonValue(value);
    }
    const article = asObjectRecord(story.article);
    if (!article) {
      if ('article' in story) {
        nextStory.article = cloneOfflineJsonValue(story.article);
      }
      return nextStory;
    }
    const boundedArticle = boundDigestArticleRecord(article);
    if (typeof boundedArticle.id === 'string' && boundedArticle.id) {
      referencedIds.add(boundedArticle.id);
      if (!referencedArticles.has(boundedArticle.id)) {
        referencedArticles.set(boundedArticle.id, boundedArticle);
      }
    }
    nextStory.article = boundedArticle;
    return nextStory;
  });
}

function boundThemeArray(
  themes: unknown,
  referencedIds: Set<string>,
  referencedArticles: Map<string, DigestPayloadRecord>,
): OfflineJsonValue[] | undefined {
  if (!Array.isArray(themes)) return undefined;
  return themes.map((entry) => {
    const theme = asObjectRecord(entry);
    if (!theme) return cloneOfflineJsonValue(entry as OfflineJsonValue);
    const nextTheme: DigestPayloadRecord = {};
    for (const [key, value] of Object.entries(theme)) {
      if (key === 'articles') continue;
      nextTheme[key] = cloneOfflineJsonValue(value);
    }
    if (Array.isArray(theme.articleIds)) {
      for (const rawId of theme.articleIds) {
        if (typeof rawId === 'string' && rawId) referencedIds.add(rawId);
      }
    }
    if (Array.isArray(theme.articles)) {
      nextTheme.articles = theme.articles.map((rawArticle) => {
        const article = asObjectRecord(rawArticle);
        if (!article) {
          return cloneOfflineJsonValue(rawArticle as OfflineJsonValue);
        }
        const boundedArticle = boundDigestArticleRecord(article);
        if (typeof boundedArticle.id === 'string' && boundedArticle.id) {
          referencedIds.add(boundedArticle.id);
          if (!referencedArticles.has(boundedArticle.id)) {
            referencedArticles.set(boundedArticle.id, boundedArticle);
          }
        }
        return boundedArticle;
      });
    }
    return nextTheme;
  });
}

function boundOfflineDigestPayload(
  rawPayload: OfflineJsonValue,
): OfflineJsonValue {
  const rawRecord = asObjectRecord(rawPayload);
  if (!rawRecord) return cloneOfflineJsonValue(rawPayload);

  const record: DigestPayloadRecord = {};
  for (const [key, value] of Object.entries(rawRecord)) {
    if (
      key === 'topStories' ||
      key === 'missedStories' ||
      key === 'briefing' ||
      key === 'themes' ||
      key === 'allArticles'
    ) {
      continue;
    }
    record[key] = cloneOfflineJsonValue(value);
  }

  const referencedIds = new Set<string>();
  const referencedArticles = new Map<string, DigestPayloadRecord>();

  if (Array.isArray(rawRecord.topStories)) {
    record.topStories =
      boundStoryArray(
        rawRecord.topStories,
        referencedIds,
        referencedArticles,
      ) ?? [];
  } else if ('topStories' in rawRecord) {
    record.topStories = cloneOfflineJsonValue(rawRecord.topStories);
  }
  if (Array.isArray(rawRecord.missedStories)) {
    record.missedStories =
      boundStoryArray(
        rawRecord.missedStories,
        referencedIds,
        referencedArticles,
      ) ?? [];
  } else if ('missedStories' in rawRecord) {
    record.missedStories = cloneOfflineJsonValue(rawRecord.missedStories);
  }

  const briefing = asObjectRecord(rawRecord.briefing);
  if (briefing) {
    const nextBriefing: DigestPayloadRecord = {};
    for (const [key, value] of Object.entries(briefing)) {
      if (
        key === 'topSignal' ||
        key === 'worthYourTime' ||
        key === 'whatChanged'
      ) {
        continue;
      }
      nextBriefing[key] = cloneOfflineJsonValue(value);
    }
    for (const section of ['topSignal', 'worthYourTime', 'whatChanged']) {
      if (Array.isArray(briefing[section])) {
        nextBriefing[section] =
          boundStoryArray(
            briefing[section],
            referencedIds,
            referencedArticles,
          ) ?? [];
      } else if (section in briefing) {
        nextBriefing[section] = cloneOfflineJsonValue(briefing[section]);
      }
    }
    record.briefing = nextBriefing;
  } else if ('briefing' in rawRecord) {
    record.briefing = cloneOfflineJsonValue(rawRecord.briefing);
  }

  if (Array.isArray(rawRecord.themes)) {
    record.themes =
      boundThemeArray(rawRecord.themes, referencedIds, referencedArticles) ??
      [];
  } else if ('themes' in rawRecord) {
    record.themes = cloneOfflineJsonValue(rawRecord.themes);
  }

  if (Array.isArray(rawRecord.allArticles)) {
    const indexed = rawRecord.allArticles
      .map((item, index) => ({
        index,
        article: asObjectRecord(item),
      }))
      .filter(
        (entry): entry is { index: number; article: DigestPayloadRecord } =>
          entry.article !== null,
      );

    const ranked = [...indexed].sort((a, b) => {
      const scoreDiff =
        getDigestArticleScore(b.article) - getDigestArticleScore(a.article);
      return scoreDiff !== 0 ? scoreDiff : a.index - b.index;
    });

    const keptIds = new Set<string>();
    for (const entry of ranked.slice(0, WEEKLY_DIGEST_LIMIT)) {
      if (typeof entry.article.id === 'string' && entry.article.id) {
        keptIds.add(entry.article.id);
      }
    }
    for (const id of referencedIds) {
      keptIds.add(id);
    }

    const boundedAll: OfflineJsonValue[] = [];
    const seenIds = new Set<string>();
    for (const entry of ranked) {
      const id = typeof entry.article.id === 'string' ? entry.article.id : null;
      if (id) {
        if (!keptIds.has(id) || seenIds.has(id)) continue;
        seenIds.add(id);
      } else if (boundedAll.length >= WEEKLY_DIGEST_LIMIT) {
        continue;
      }
      boundedAll.push(boundDigestArticleRecord(entry.article));
    }
    for (const [id, article] of referencedArticles) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        boundedAll.push(article);
      }
    }
    record.allArticles = boundedAll;
  } else if ('allArticles' in rawRecord) {
    record.allArticles = cloneOfflineJsonValue(rawRecord.allArticles);
  }

  if (
    'aiGenerated' in record ||
    'aiEnabled' in record ||
    'totalArticles' in record ||
    'synthesisStatus' in record
  ) {
    record.synthesisStatus = inferDigestSynthesisStatus({
      synthesisStatus: record.synthesisStatus,
      totalArticles:
        typeof record.totalArticles === 'number' ? record.totalArticles : null,
      allArticles: Array.isArray(record.allArticles)
        ? record.allArticles
        : null,
      aiGenerated:
        typeof record.aiGenerated === 'boolean' ? record.aiGenerated : null,
      aiEnabled:
        typeof record.aiEnabled === 'boolean' ? record.aiEnabled : null,
    });
  }

  return record;
}

function sortCachedDigests(a: CachedDigest, b: CachedDigest): number {
  const aiDiff = Number(isAiDigestRecord(b)) - Number(isAiDigestRecord(a));
  if (aiDiff !== 0) return aiDiff;
  return b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
}

function makeCachedDigest(
  scope: string,
  digest: OfflineDigest,
  updatedAt = now(),
  previous?: CachedDigest,
): CachedDigest {
  return {
    ...digest,
    cacheVersion: OFFLINE_CACHE_VERSION,
    scope,
    key: scopedKey(scope, digest.id),
    cachedAt: previous?.cachedAt ?? updatedAt,
    updatedAt,
  };
}

export async function cacheDigest(
  userScope: string,
  digest: OfflineDigest,
  limits: OfflineStorageLimits = {},
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) return;
  const generation = expectedGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    if (isDigestPayloadEmpty(digest.payload)) {
      return;
    }

    const digestLimit = normalizeLimits(limits).digests;
    const existing = (await getAllRecords<CachedDigest>('digests')).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
    if (generation !== clearGeneration) return;
    const boundedPayload = boundOfflineDigestPayload(digest.payload);
    const incomingIsAi = isAiDigestPayload(boundedPayload);
    const incomingWindowDays = getDigestWindowDays(boundedPayload);

    // Do not let a non-AI fallback response shadow an existing AI briefing for the same window.
    if (
      !incomingIsAi &&
      incomingWindowDays !== null &&
      existing.some(
        (item) =>
          isAiDigestRecord(item) &&
          getDigestWindowDays(item.payload) === incomingWindowDays,
      )
    ) {
      return;
    }

    const existingByKey = new Map(existing.map((item) => [item.key, item]));
    const merged = new Map(existingByKey);
    const targetKey = scopedKey(scope, digest.id);
    const previous = merged.get(targetKey);

    // Prevent overwriting an existing AI briefing at the same key with a non-AI payload.
    if (previous && isAiDigestRecord(previous) && !incomingIsAi) {
      return;
    }

    const maxExistingUpdatedAt = existing.reduce(
      (max, item) => Math.max(max, item.updatedAt),
      0,
    );
    const timestamp = incomingIsAi
      ? Math.max(now(), maxExistingUpdatedAt + 1)
      : now();

    const nextRecord = makeCachedDigest(
      scope,
      {
        ...digest,
        payload: boundedPayload,
      },
      timestamp,
      previous,
    );
    merged.set(targetKey, nextRecord);

    const prioritized = [...merged.values()]
      .sort(sortCachedDigests)
      .slice(0, digestLimit);

    const aiKept = prioritized.filter(isAiDigestRecord);
    const nonAiKept = prioritized.filter((item) => !isAiDigestRecord(item));
    if (aiKept.length > 0 && nonAiKept.length > 0) {
      const minAiUpdatedAt = aiKept.reduce(
        (min, item) => Math.min(min, item.updatedAt),
        Infinity,
      );
      let ceiling = minAiUpdatedAt - 1;
      for (let i = 0; i < nonAiKept.length; i += 1) {
        if (nonAiKept[i].updatedAt > ceiling) {
          nonAiKept[i] = {
            ...nonAiKept[i],
            updatedAt: ceiling,
          };
        }
        ceiling = nonAiKept[i].updatedAt - 1;
      }
    }

    const kept = [...aiKept, ...nonAiKept];
    const keptKeys = new Set(kept.map((item) => item.key));
    const deleteKeys = existing
      .filter((item) => !keptKeys.has(item.key))
      .map((item) => item.key);
    const recordsToWrite = kept.filter(
      (item) => existingByKey.get(item.key) !== item,
    );
    if (generation !== clearGeneration) return;
    await replaceRecords('digests', recordsToWrite, deleteKeys);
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
    .sort(sortCachedDigests);
  return limit === undefined ? digests : digests.slice(0, Math.max(0, limit));
}

export async function cacheOfflineSnapshot(
  userScope: string,
  snapshot: OfflineLibrarySnapshot,
  limits: OfflineStorageLimits = {},
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (
    expectedGeneration !== clearGeneration ||
    inFlightClears > 0 ||
    hasSyntheticOfflineFallback(snapshot) ||
    (typeof snapshot.snapshotAt === 'number' && snapshot.snapshotAt <= 0)
  ) {
    return;
  }

  const generation = expectedGeneration;
  let shouldReplay = false;
  let acceptedSnapshot = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;

    const normalizedLimits = normalizeLimits(limits);
    const watermarkEval = await evaluateServerWatermark(
      scope,
      snapshot.serverStateAt,
      generation,
    );
    if (generation !== clearGeneration) return;

    if (
      typeof snapshot.snapshotAt === 'number' &&
      Number.isFinite(snapshot.snapshotAt) &&
      snapshot.snapshotAt > 0
    ) {
      const snapshotKey = `last-snapshot-at:${scope}`;
      const prevSnapshotAt = await getMetaValue(snapshotKey);
      if (generation !== clearGeneration) return;
      if (
        !watermarkEval.isRollback &&
        typeof prevSnapshotAt === 'number' &&
        Number.isFinite(prevSnapshotAt) &&
        snapshot.snapshotAt < prevSnapshotAt
      ) {
        return;
      }
      const normalizedSnapshotAt = Math.floor(snapshot.snapshotAt);
      await putMetaValue(snapshotKey, normalizedSnapshotAt);
      if (watermarkEval.isRollback || Array.isArray(snapshot.savedArticles)) {
        const savedSnapshotKey = `last-saved-snapshot-at:${scope}`;
        const prevSavedAt = await getMetaValue(savedSnapshotKey);
        if (generation !== clearGeneration) return;
        if (
          watermarkEval.isRollback ||
          typeof prevSavedAt !== 'number' ||
          !Number.isFinite(prevSavedAt) ||
          normalizedSnapshotAt > prevSavedAt
        ) {
          await putMetaValue(savedSnapshotKey, normalizedSnapshotAt);
        }
      }
    } else if (watermarkEval.isRollback) {
      await putMetaValue(`last-snapshot-at:${scope}`, 0);
      if (generation === clearGeneration) {
        await putMetaValue(`last-saved-snapshot-at:${scope}`, 0);
      }
    }

    acceptedSnapshot = true;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const initialActiveByArticleId = buildActiveMutationsByArticleId(
      scope,
      pending,
    );
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const failedSaveIds = getFailedSaveArticleIds(scope, pending);
    const hasAuthoritativeSavedList = Array.isArray(snapshot.savedArticles);
    const serverSavedIds = new Set(
      (snapshot.savedArticles ?? [])
        .map((article) => article.id)
        .filter(Boolean),
    );
    const requeued =
      watermarkEval.isRollback && hasAuthoritativeSavedList
        ? await requeueRollbackSaves(
            scope,
            existing,
            pending,
            initialActiveByArticleId,
            pendingSaveKeys,
            failedSaveIds,
            serverSavedIds,
            normalizedLimits.savedArticles,
            watermarkEval.restoredWatermark,
            watermarkEval.previousWatermark,
            generation,
          )
        : false;

    const existingByKey = new Map(
      existing.map((article) => [article.key, article]),
    );
    const reconciled = new Map<string, CachedArticle>();
    const savedSnapshotIds = hasAuthoritativeSavedList ? serverSavedIds : null;

    const feedOrRecoveryIds = new Set(
      [...(snapshot.articles ?? []), ...(snapshot.recoveryArticles ?? [])]
        .map((article) => article.id)
        .filter(Boolean),
    );
    const incomingArticles = [
      ...(snapshot.articles ?? []).map((article) =>
        savedSnapshotIds && article.saved === undefined
          ? { ...article, saved: savedSnapshotIds.has(article.id) }
          : article,
      ),
      ...(snapshot.recoveryArticles ?? []).map((article) =>
        savedSnapshotIds && article.saved === undefined
          ? { ...article, saved: savedSnapshotIds.has(article.id) }
          : article,
      ),
      ...(snapshot.savedArticles ?? []).map((article) => ({
        ...article,
        saved: true,
      })),
    ];
    const incomingIds = new Set(
      incomingArticles.map((article) => article.id).filter(Boolean),
    );
    const woken = await wakeRegeneratedSaves(
      scope,
      pending,
      incomingIds,
      generation,
    );
    shouldReplay = requeued || woken;

    const activeByArticleId =
      requeued || woken
        ? buildActiveMutationsByArticleId(scope, pending)
        : initialActiveByArticleId;
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
      failedSaveIds,
    );
    const pendingArticleKeys = getPendingArticleKeys(scope, pending);

    for (const article of incomingArticles) {
      if (!article.id) continue;
      const key = scopedKey(scope, article.id);
      const previous = reconciled.get(key) ?? existingByKey.get(key);
      const serverSaved =
        article.saved !== undefined
          ? Boolean(article.saved)
          : !hasAuthoritativeSavedList && Boolean(previous?.saved);
      const syncedStamp = resolveSavedWatermarkStamp(
        serverSaved,
        false,
        existingByKey.get(key),
        watermarkEval.incomingWatermark,
      );
      const withLocalIntent = applyPendingIntentFromIndex(
        mergeArticleWithPrevious(article, previous, {
          local_only: false,
          ...(article.saved === undefined &&
          !hasAuthoritativeSavedList &&
          previous?.saved !== undefined
            ? { saved: previous.saved }
            : {}),
          ...(syncedStamp !== undefined
            ? { syncedServerStateAt: syncedStamp }
            : {}),
        }),
        activeByArticleId,
      );
      if (
        withLocalIntent.saved !== true &&
        !feedOrRecoveryIds.has(article.id)
      ) {
        continue;
      }
      reconciled.set(
        key,
        makeCachedArticle(
          scope,
          withLocalIntent,
          existingByKey.get(key),
          timestamp,
        ),
      );
    }

    for (const previous of existing) {
      if (reconciled.has(previous.key)) continue;
      const resolvedPrevious = applyPendingIntentFromIndex(
        previous,
        activeByArticleId,
      );
      const isProtectedSaved = protectedSavedKeys.has(previous.key);
      const preserveExistingSavedWhenOmitted =
        !hasAuthoritativeSavedList && resolvedPrevious.saved === true;
      if (
        isProtectedSaved ||
        preserveExistingSavedWhenOmitted ||
        pendingArticleKeys.has(previous.key)
      ) {
        const effectiveSaved =
          isProtectedSaved || preserveExistingSavedWhenOmitted;
        const withLocalIntent = applyPendingIntentFromIndex(
          {
            ...previous,
            saved: effectiveSaved,
            ...(effectiveSaved || previous.syncedServerStateAt === undefined
              ? {}
              : { syncedServerStateAt: null }),
          },
          activeByArticleId,
        );
        reconciled.set(
          previous.key,
          makeCachedArticle(
            scope,
            {
              ...withLocalIntent,
              local_only: hasAuthoritativeSavedList
                ? withLocalIntent.saved === true
                : Boolean(previous.local_only),
            },
            previous,
            timestamp,
          ),
        );
      }
    }

    const kept = trimArticles(
      [...reconciled.values()],
      normalizedLimits,
      protectedSavedKeys,
      pendingArticleKeys,
      getPendingVisibleArticleKeys(scope, pending),
    );
    if (generation !== clearGeneration) return;
    await commitArticleChanges(existing, kept);
  });

  if (shouldReplay && generation === clearGeneration) dispatchOutboxReplay();

  if (acceptedSnapshot && generation === clearGeneration) {
    for (const digest of snapshot.digests ?? []) {
      if (generation !== clearGeneration) break;
      await cacheDigest(userScope, digest, limits, generation);
    }
  }
}

function layoutSummaryMetaKey(scope: string): string {
  return `${LAYOUT_SUMMARY_KEY_PREFIX}${scope}`;
}

function normalizeLayoutFeedSummary(
  summary: CachedLayoutFeedSummary,
): CachedLayoutFeedSummary {
  const totalFeeds =
    typeof summary.totalFeeds === 'number' &&
    Number.isFinite(summary.totalFeeds) &&
    summary.totalFeeds >= 0
      ? Math.floor(summary.totalFeeds)
      : 0;
  const pausedFeeds =
    typeof summary.pausedFeeds === 'number' &&
    Number.isFinite(summary.pausedFeeds) &&
    summary.pausedFeeds >= 0
      ? Math.min(totalFeeds, Math.floor(summary.pausedFeeds))
      : 0;
  const feedCategories = Array.from(
    new Set(
      (Array.isArray(summary.feedCategories) ? summary.feedCategories : [])
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item.length > 0),
    ),
  ).sort((left, right) =>
    left.localeCompare(right, undefined, { sensitivity: 'base' }),
  );
  const feeds: CachedLayoutFeedItem[] | undefined = Array.isArray(summary.feeds)
    ? summary.feeds
        .filter((feed): feed is CachedLayoutFeedItem =>
          Boolean(feed && typeof feed.id === 'string' && feed.id.length > 0),
        )
        .slice(0, 500)
        .map((feed) => ({
          id: feed.id,
          title: typeof feed.title === 'string' ? feed.title : 'Untitled',
          icon_url: typeof feed.icon_url === 'string' ? feed.icon_url : null,
          category:
            typeof feed.category === 'string' && feed.category.trim().length > 0
              ? feed.category.trim()
              : null,
          unread_count:
            typeof feed.unread_count === 'number' &&
            Number.isFinite(feed.unread_count) &&
            feed.unread_count >= 0
              ? Math.floor(feed.unread_count)
              : 0,
        }))
    : undefined;
  const globalSettings =
    summary.globalSettings && typeof summary.globalSettings === 'object'
      ? {
          articleOpenMode:
            typeof summary.globalSettings.articleOpenMode === 'string' &&
            summary.globalSettings.articleOpenMode
              ? summary.globalSettings.articleOpenMode
              : 'app',
          hideOnOpen: Boolean(summary.globalSettings.hideOnOpen),
        }
      : undefined;

  return {
    totalFeeds,
    pausedFeeds,
    feedCategories,
    ...(feeds !== undefined ? { feeds } : {}),
    ...(globalSettings !== undefined ? { globalSettings } : {}),
  };
}

export async function cacheLayoutFeedSummary(
  userScope: string,
  summary: CachedLayoutFeedSummary,
): Promise<void> {
  const generation = clearGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const normalized = normalizeLayoutFeedSummary(summary);
    await putMetaValue(layoutSummaryMetaKey(scope), JSON.stringify(normalized));
  });
}

export async function getCachedLayoutFeedSummary(
  userScope: string,
): Promise<CachedLayoutFeedSummary | null> {
  const scope = normalizeOfflineScope(userScope);
  const activeScope = await getMetaValue(ACTIVE_SCOPE_KEY);
  if (activeScope !== undefined && activeScope !== scope) return null;
  const raw = await getMetaValue(layoutSummaryMetaKey(scope));
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedLayoutFeedSummary> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return normalizeLayoutFeedSummary({
      totalFeeds: Number(parsed.totalFeeds ?? 0),
      pausedFeeds: Number(parsed.pausedFeeds ?? 0),
      feedCategories: Array.isArray(parsed.feedCategories)
        ? parsed.feedCategories
        : [],
      feeds: Array.isArray(parsed.feeds) ? parsed.feeds : undefined,
      globalSettings: parsed.globalSettings,
    });
  } catch {
    return null;
  }
}

export type ReconcileCachedFeedAction =
  | { type: 'delete'; articleIds?: ReadonlyArray<string> }
  | { type: 'clear' }
  | {
      type: 'update';
      enabled?: boolean;
      title?: string | null;
      category?: string | null;
      openMode?: string | null;
    };

export type ReconcileCachedFeedUpdateEntry = {
  id: string;
  enabled?: boolean;
  title?: string | null;
  category?: string | null;
  openMode?: string | null;
};

async function reconcileCachedFeedMap(
  userScope: string,
  actionsByFeedId: ReadonlyMap<string, ReconcileCachedFeedAction>,
): Promise<void> {
  if (actionsByFeedId.size === 0) return;

  const generation = clearGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const timestamp = now();
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      getPendingSaveKeys(scope, pending),
      getFailedSaveArticleIds(scope, pending),
    );
    const updated: CachedArticle[] = [];
    let hasExplicitDeletedArticleIds = false;
    const deletedArticleIds = new Set<string>();
    for (const feedAction of actionsByFeedId.values()) {
      if (feedAction.type === 'delete' && feedAction.articleIds) {
        hasExplicitDeletedArticleIds = true;
        for (const id of feedAction.articleIds) {
          if (typeof id === 'string' && id.trim()) {
            deletedArticleIds.add(id.trim());
          }
        }
      }
    }

    for (const article of existing) {
      const action = article.feed_id
        ? actionsByFeedId.get(article.feed_id)
        : undefined;
      if (!action) {
        updated.push(article);
        continue;
      }
      if (action.type === 'delete') {
        if (hasExplicitDeletedArticleIds) {
          deletedArticleIds.add(article.id);
        }
        continue;
      }
      const resolved = applyPendingIntentFromIndex(article, activeByArticleId);
      const isSavedOrProtected =
        resolved.saved === true || protectedSavedKeys.has(article.key);
      if (action.type === 'clear') {
        if (isSavedOrProtected) {
          updated.push(makeCachedArticle(scope, resolved, article, timestamp));
        }
        continue;
      }
      if (action.type !== 'update') continue;
      const isDisabled =
        action.enabled === false ||
        (action.enabled === undefined &&
          (article.feed_enabled === false || article.feed_enabled === 0));
      if (isDisabled && !isSavedOrProtected) {
        continue;
      }
      updated.push(
        makeCachedArticle(
          scope,
          {
            ...resolved,
            ...(action.enabled !== undefined
              ? { feed_enabled: action.enabled }
              : {}),
            ...(action.title !== undefined ? { feed_title: action.title } : {}),
            ...(action.openMode !== undefined
              ? { feed_open_mode: action.openMode }
              : {}),
            ...(action.category !== undefined
              ? { feed_category: action.category || null }
              : {}),
          },
          article,
          timestamp,
        ),
      );
    }

    if (generation !== clearGeneration) return;
    if (hasExplicitDeletedArticleIds && deletedArticleIds.size > 0) {
      const removedOutboxIds = pending
        .filter(
          (mutation) =>
            mutation.scope === scope &&
            deletedArticleIds.has(mutation.articleId),
        )
        .map((mutation) => mutation.id);
      if (removedOutboxIds.length > 0) {
        await replaceRecords('outbox', [], removedOutboxIds);
      }
    }

    await commitArticleChanges(existing, updated);
  });
}

export async function reconcileCachedFeeds(
  userScope: string,
  feedIds: string | ReadonlyArray<string>,
  action: ReconcileCachedFeedAction,
): Promise<void> {
  const ids = typeof feedIds === 'string' ? [feedIds] : feedIds;
  const actionsByFeedId = new Map<string, ReconcileCachedFeedAction>();
  for (const rawId of ids) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (id.length > 0) {
      actionsByFeedId.set(id, action);
    }
  }
  return reconcileCachedFeedMap(userScope, actionsByFeedId);
}

export async function reconcileCachedFeed(
  userScope: string,
  feedId: string,
  action: ReconcileCachedFeedAction,
): Promise<void> {
  return reconcileCachedFeeds(userScope, [feedId], action);
}

export async function reconcileCachedFeedUpdates(
  userScope: string,
  updates: ReadonlyArray<ReconcileCachedFeedUpdateEntry>,
): Promise<void> {
  const actionsByFeedId = new Map<string, ReconcileCachedFeedAction>();
  for (const entry of updates) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) continue;
    actionsByFeedId.set(id, {
      type: 'update',
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.category !== undefined ? { category: entry.category } : {}),
      ...(entry.openMode !== undefined ? { openMode: entry.openMode } : {}),
    });
  }
  return reconcileCachedFeedMap(userScope, actionsByFeedId);
}

function triggerOfflineBodyRefreshIfOnline(
  userScope: string,
  fetchImpl?: typeof fetch,
): void {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    void refreshOfflineArticleBodies(userScope, fetchImpl).catch(() => false);
  }
}

export type SyncOfflineFeedActionOptions = {
  resumed?: boolean;
  fetchImpl?: typeof fetch;
};

export async function syncOfflineFeedAction(
  userScope: string | null | undefined,
  feedIds: string | ReadonlyArray<string>,
  action: ReconcileCachedFeedAction,
  options: SyncOfflineFeedActionOptions = {},
): Promise<void> {
  const scope = userScope?.trim() || 'admin';
  await reconcileCachedFeeds(scope, feedIds, action);
  if (options.resumed && action.type === 'update' && action.enabled === true) {
    triggerOfflineBodyRefreshIfOnline(scope, options.fetchImpl);
  }
}

export async function syncOfflineFeedUpdates(
  userScope: string | null | undefined,
  updates: ReadonlyArray<ReconcileCachedFeedUpdateEntry>,
  options: {
    refreshBodies?: boolean;
    awaitBodyRefresh?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  const scope = userScope?.trim() || 'admin';
  await reconcileCachedFeedUpdates(scope, updates);
  const shouldRefresh =
    options.refreshBodies ?? updates.some((entry) => entry.enabled === true);
  if (
    shouldRefresh &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  ) {
    const refreshPromise = refreshOfflineArticleBodies(
      scope,
      options.fetchImpl,
    ).catch(() => false);
    if (options.awaitBodyRefresh !== false) {
      await refreshPromise;
    }
  }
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

  const normalizedScope = normalizeOfflineScope(userScope);
  const generation = clearGeneration;
  if (
    inFlightClears > 0 ||
    (inFlightActivations > 0 &&
      latestRequestedScope !== null &&
      latestRequestedScope !== normalizedScope)
  ) {
    return false;
  }

  const response = await fetchImpl('/api/offline/articles', {
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || generation !== clearGeneration) return false;

  const payload: unknown = await response.json();
  if (generation !== clearGeneration) return false;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const snapshot = payload as {
    articles?: unknown;
    savedArticles?: unknown;
    recoveryArticles?: unknown;
    offlineFallback?: unknown;
    sessionId?: unknown;
    snapshotAt?: unknown;
    serverStateAt?: unknown;
  };
  if (
    hasSyntheticOfflineFallback(snapshot) ||
    (typeof snapshot.snapshotAt === 'number' &&
      (!Number.isFinite(snapshot.snapshotAt) || snapshot.snapshotAt <= 0)) ||
    !Array.isArray(snapshot.articles) ||
    !Array.isArray(snapshot.savedArticles)
  ) {
    return false;
  }

  const scopeAfterFetch = await resolveWritableScope(
    normalizedScope,
    generation,
  );
  if (!scopeAfterFetch || generation !== clearGeneration) return false;

  await cacheOfflineSnapshot(
    normalizedScope,
    {
      articles: snapshot.articles.filter(isOfflineArticle),
      savedArticles: snapshot.savedArticles.filter(isOfflineArticle),
      ...(Array.isArray(snapshot.recoveryArticles)
        ? {
            recoveryArticles:
              snapshot.recoveryArticles.filter(isOfflineArticle),
          }
        : {}),
      snapshotAt:
        typeof snapshot.snapshotAt === 'number' &&
        Number.isFinite(snapshot.snapshotAt)
          ? snapshot.snapshotAt
          : undefined,
      serverStateAt:
        typeof snapshot.serverStateAt === 'number' &&
        Number.isFinite(snapshot.serverStateAt)
          ? snapshot.serverStateAt
          : undefined,
    },
    {},
    generation,
  );
  return generation === clearGeneration;
}

const DEFAULT_OFFLINE_BODY_REFRESH_DEBOUNCE_MS = 600;
let scheduledBodyRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightBodyRefresh: Promise<boolean> | null = null;
let pendingTrailingRefresh: {
  userScope: string;
  delayMs: number;
  fetchImpl: typeof fetch;
} | null = null;

export function cancelScheduledOfflineArticleBodyRefresh(): void {
  if (scheduledBodyRefreshTimer !== null) {
    clearTimeout(scheduledBodyRefreshTimer);
    scheduledBodyRefreshTimer = null;
  }
  pendingTrailingRefresh = null;
}

export function scheduleOfflineArticleBodyRefresh(
  userScope: string,
  options: {
    delayMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): void {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  const delayMs = Math.max(
    0,
    Math.floor(options.delayMs ?? DEFAULT_OFFLINE_BODY_REFRESH_DEBOUNCE_MS),
  );
  const fetchImpl = options.fetchImpl ?? fetch;

  if (inFlightBodyRefresh) {
    pendingTrailingRefresh = { userScope, delayMs, fetchImpl };
    return;
  }

  if (scheduledBodyRefreshTimer !== null) {
    clearTimeout(scheduledBodyRefreshTimer);
  }
  scheduledBodyRefreshTimer = setTimeout(() => {
    scheduledBodyRefreshTimer = null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }
    const run = refreshOfflineArticleBodies(userScope, fetchImpl)
      .catch(() => false)
      .finally(() => {
        if (inFlightBodyRefresh === run) {
          inFlightBodyRefresh = null;
        }
        const trailing = pendingTrailingRefresh;
        pendingTrailingRefresh = null;
        if (trailing) {
          scheduleOfflineArticleBodyRefresh(trailing.userScope, {
            delayMs: trailing.delayMs,
            fetchImpl: trailing.fetchImpl,
          });
        }
      });
    inFlightBodyRefresh = run;
  }, delayMs);
}

export async function applyMutationsToCachedArticles(
  userScope: string,
  mutations: ReadonlyArray<{ articleId: string; type: OfflineMutationType }>,
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (
    mutations.length === 0 ||
    expectedGeneration !== clearGeneration ||
    inFlightClears > 0
  ) {
    return;
  }
  const generation = expectedGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const unsaveIds = new Set(
      mutations
        .filter((item) => item.type === 'unsave')
        .map((item) => item.articleId),
    );
    if (unsaveIds.size > 0) {
      const pending = await getAllRecords<OfflineMutation>('outbox');
      if (generation !== clearGeneration) return;
      const removedSaveIds = pending
        .filter(
          (mutation) =>
            mutation.scope === scope &&
            unsaveIds.has(mutation.articleId) &&
            mutation.type === 'save',
        )
        .map((mutation) => mutation.id);
      if (removedSaveIds.length > 0) {
        await replaceRecords('outbox', [], removedSaveIds);
      }
    }
    const articles = await getScopedArticles(scope);
    if (generation !== clearGeneration) return;
    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();
    for (const { articleId, type } of mutations) {
      const original = byId.get(articleId);
      const current = changed.get(articleId) ?? original;
      if (!current || !original) continue;
      const applied = applyMutationToArticle(current, type);
      const updated = makeCachedArticle(
        scope,
        {
          ...applied,
          ...(type === 'unsave'
            ? {
                local_only: false,
                ...(current.syncedServerStateAt !== undefined
                  ? { syncedServerStateAt: null }
                  : {}),
              }
            : {}),
        },
        original,
      );
      if (updated !== original) {
        changed.set(articleId, updated);
      } else {
        changed.delete(articleId);
      }
    }
    if (changed.size === 0 || generation !== clearGeneration) return;
    await putRecords('articles', [...changed.values()]);
    notifyOfflineArticlesChanged();
  });
}

export async function applyMutationToCachedArticle(
  userScope: string,
  articleId: string,
  type: OfflineMutationType,
  expectedGeneration = clearGeneration,
): Promise<void> {
  return applyMutationsToCachedArticles(
    userScope,
    [{ articleId, type }],
    expectedGeneration,
  );
}

export async function clearOfflinePrivateData(): Promise<void> {
  cancelScheduledOfflineArticleBodyRefresh();
  latestRequestedScope = null;
  clearGeneration += 1;
  const clearGen = clearGeneration;
  inFlightClears += 1;
  clearReaderWebStorage();
  try {
    await serialize(async () => {
      let cleanupError: unknown;

      removeReaderWebStorageEntries();

      try {
        await clearOfflineStores();
      } catch (error) {
        cleanupError ??= error;
      }

      // Persist an explicit signed-out scope sentinel so delayed async callbacks
      // invoked after sign-out completes cannot bootstrap an old user's scope.
      if (clearGen === clearGeneration) {
        try {
          await putMetaValue(ACTIVE_SCOPE_KEY, '');
          failedSignOutFence = false;
        } catch (error) {
          failedSignOutFence = true;
          cleanupError ??= error;
        }
      }

      try {
        await clearPrivateCacheStorage();
      } catch (error) {
        cleanupError ??= error;
      }

      if (
        typeof navigator !== 'undefined' &&
        navigator.serviceWorker?.controller
      ) {
        try {
          navigator.serviceWorker.controller.postMessage({
            type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA',
          });
        } catch (error) {
          cleanupError ??= error;
        }
      }

      if (cleanupError !== undefined) {
        throw cleanupError;
      }
    });
  } finally {
    inFlightClears -= 1;
  }
}
