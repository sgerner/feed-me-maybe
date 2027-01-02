import { isArticleSnoozed } from '#lib/article-snooze.ts';
import { normalizeCategoryKey } from '#lib/category.ts';
import { isFeedSnoozed } from '#lib/feed-snooze.ts';
import {
  type CacheWriteOptions,
  clearOfflineStores,
  getAllRecords,
  getMetaValue,
  getMetaValues,
  isQuotaExceededError,
  MAX_QUOTA_EVICTION_PASSES,
  normalizeOfflineScope,
  putMetaValue,
  putMetaValues,
  putRecords,
  replaceRecords,
  scopedKey,
  updateMetaValues,
  withQuotaRecovery,
  type OfflineMetaValue,
} from './db';
import {
  clearOnlineSaves,
  clearSettledOnlineSave,
  getNewerSettledOnlineSaveKeys,
  getProtectedOnlineSaveKeys,
  recordSettledOnlineSave,
} from './online-saves';
import {
  applyMutationToArticle,
  DEFAULT_OFFLINE_GLOBAL_SETTINGS,
  hasSyntheticOfflineFallback,
  isArticleInProgress,
  isValidOfflineHideReason,
  matchesOfflineVisibility,
  mutationDedupeKey,
  parseStoredArticleSort,
  parseStoredFeedFilter,
  parseStoredHideOnOpen,
  parseStoredKeywordSpotlightsSetting,
  parseStoredMarkReadOnScroll,
  resolveOfflineHideReason,
  supersedesMutationType,
  type OfflineVisibilityFilter,
  type OfflineVisibilityOptions,
  createOfflineId,
} from './state';
import { clearReaderSessionState } from '#lib/reader-queue.ts';
import {
  inferDigestSynthesisStatus,
  WEEKLY_DIGEST_LIMIT,
} from '#lib/digest-types.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';
import {
  DEFAULT_OFFLINE_LIMITS,
  OFFLINE_ARTICLE_IMAGE_CACHE_NAME,
  OFFLINE_ARTICLE_IMAGE_MAX_ENTRIES,
  OFFLINE_CACHE_VERSION,
  SNAPSHOT_ETAG_PREFIX,
  type CachedArticle,
  type CachedDigest,
  type CachedLayoutFeedItem,
  type CachedLayoutFeedSummary,
  type CacheArticlesOptions,
  type CacheSavedArticlesOptions,
  type GetCachedArticlesOptions,
  type OfflineArticle,
  type OfflineArticleSort,
  type OfflineDigest,
  type OfflineGlobalSettings,
  type OfflineHideReason,
  type OfflineJsonValue,
  type OfflineLibrarySnapshot,
  type OfflineMutation,
  type OfflineMutationType,
  type OfflinePreBoostState,
  type OfflineReadingCheckpoint,
  type OfflineReplayedAfterState,
  type OfflineStorageEstimate,
  type OfflineStorageLimits,
  type OfflineStorageSummary,
  type ProtectedSavedState,
} from './types';

const ACTIVE_SCOPE_KEY = 'active-scope';
const LAYOUT_SUMMARY_KEY_PREFIX = 'layout-feed-summary:';
const READING_PROGRESS_STORAGE_KEY = 'feed-me-maybe:reading-progress';
const SIDEBAR_OPEN_CATEGORIES_STORAGE_KEY =
  'feed-me-maybe:sidebar-open-categories';
export const SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY =
  'feed-me-maybe:saved-feed-token-callout-dismissed';
const cachedGlobalSettingsByScope = new Map<string, OfflineGlobalSettings>();
const cachedStateAnchorByScope = new Map<string, string | null>();

function hideOnOpenMetaKey(scope: string): string {
  return `hide-on-open:${scope}`;
}

function markReadOnScrollMetaKey(scope: string): string {
  return `mark-read-on-scroll:${scope}`;
}

function articleOpenModeMetaKey(scope: string): string {
  return `article-open-mode:${scope}`;
}

function defaultArticleSortMetaKey(scope: string): string {
  return `default-article-sort:${scope}`;
}

function defaultFeedFilterMetaKey(scope: string): string {
  return `default-feed-filter:${scope}`;
}

function keywordSpotlightsMetaKey(scope: string): string {
  return `keyword-spotlights:${scope}`;
}

export const IMMUTABLE_CHUNKS_CACHE_NAME = 'feed-me-maybe-immutable-chunks-v1';
export const OFFLINE_ARTICLES_CHANGED_EVENT =
  'feed-me-maybe:offline-articles-changed';
export const OFFLINE_PRIVATE_DATA_CLEARED_EVENT =
  'feed-me-maybe:private-data-cleared';
export const PRIVATE_CACHE_NAMES: readonly string[] = [
  OFFLINE_ARTICLE_IMAGE_CACHE_NAME,
];

const HERO_IMAGE_PREFETCH_CONCURRENCY = 4;
const HERO_IMAGE_PREFETCH_TIMEOUT_MS = 8_000;
const HERO_IMAGE_PREFETCH_BATCH_DEADLINE_MS = 30_000;
const activeHeroImagePrefetchControllers = new Set<AbortController>();
let heroImagePrefetchRunToken = 0;
let activeHeroImagePrefetchPromise: Promise<void> = Promise.resolve();
let scheduledHeroImagePrefetchPromise: Promise<void> | null = null;

export function abortActiveHeroImagePrefetches(): void {
  heroImagePrefetchRunToken += 1;
  scheduledHeroImagePrefetchPromise = null;
  for (const controller of activeHeroImagePrefetchControllers) {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on already-settled controllers.
    }
  }
  activeHeroImagePrefetchControllers.clear();
}

/**
 * Promise for the most recently scheduled detached hero image warm, or null
 * when the last successful refresh scheduled no warm (prefetch disabled,
 * offline, clearing, or no Cache Storage). Resolves when that warm finishes.
 */
export function getScheduledHeroImagePrefetchPromise(): Promise<void> | null {
  return scheduledHeroImagePrefetchPromise;
}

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
    historyArticles: Math.max(
      0,
      Math.floor(
        limits.historyArticles ?? DEFAULT_OFFLINE_LIMITS.historyArticles,
      ),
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
    articleBodyBytes: Math.max(
      0,
      Math.floor(
        limits.articleBodyBytes ?? DEFAULT_OFFLINE_LIMITS.articleBodyBytes,
      ),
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

// Mirrors ENCLOSURE_QUEUE_STORAGE_KEY; the service worker cannot import lib/client.
const ENCLOSURE_QUEUE_KEY = 'fmm:enclosure-queue:v1';

function removeReaderWebStorageEntries(): void {
  const host = globalThis as unknown as BrowserStorageHost;

  try {
    host.localStorage?.removeItem(READING_PROGRESS_STORAGE_KEY);
    host.localStorage?.removeItem(SIDEBAR_OPEN_CATEGORIES_STORAGE_KEY);
    host.localStorage?.removeItem(
      SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY,
    );
    host.localStorage?.removeItem(ENCLOSURE_QUEUE_KEY);
  } catch {
    // Ignore storage access errors in restricted contexts.
  }

  try {
    clearReaderSessionState(host.sessionStorage ?? null);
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

  // Account switches and re-activations after sign-out are hard privacy
  // boundaries. A single-origin PWA must not leave a prior account's data
  // available to the next one.
  if (previousScope !== undefined && previousScope !== scope) {
    clearGeneration += 1;
    const activeGeneration = clearGeneration;
    cachedGlobalSettingsByScope.clear();
    cachedStateAnchorByScope.clear();
    clearOnlineSaves();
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
    await putMetaValues([
      [ACTIVE_SCOPE_KEY, scope],
      ['cache-version', OFFLINE_CACHE_VERSION],
    ]);
  }
  return scope;
}

async function getOfflineGlobalSettingsInternal(
  scope: string,
): Promise<OfflineGlobalSettings> {
  const hideOnOpenKey = hideOnOpenMetaKey(scope);
  const markReadOnScrollKey = markReadOnScrollMetaKey(scope);
  const openModeKey = articleOpenModeMetaKey(scope);
  const defaultSortKey = defaultArticleSortMetaKey(scope);
  const defaultFilterKey = defaultFeedFilterMetaKey(scope);
  const keywordSpotlightsKey = keywordSpotlightsMetaKey(scope);
  const values = await getMetaValues([
    hideOnOpenKey,
    markReadOnScrollKey,
    openModeKey,
    defaultSortKey,
    defaultFilterKey,
    keywordSpotlightsKey,
  ]);
  const rawHideOnOpen = values.get(hideOnOpenKey);
  const rawMarkReadOnScroll = values.get(markReadOnScrollKey);
  const rawOpenMode = values.get(openModeKey);
  const rawDefaultSort = values.get(defaultSortKey);
  const rawDefaultFilter = values.get(defaultFilterKey);
  const rawKeywordSpotlights = values.get(keywordSpotlightsKey);
  const cached = cachedGlobalSettingsByScope.get(scope);
  const resolved: OfflineGlobalSettings = {
    articleOpenMode:
      typeof rawOpenMode === 'string' && rawOpenMode
        ? rawOpenMode
        : (cached?.articleOpenMode ??
          DEFAULT_OFFLINE_GLOBAL_SETTINGS.articleOpenMode),
    hideOnOpen:
      rawHideOnOpen !== undefined
        ? parseStoredHideOnOpen(rawHideOnOpen)
        : (cached?.hideOnOpen ?? DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen),
    markReadOnScroll:
      rawMarkReadOnScroll !== undefined
        ? parseStoredMarkReadOnScroll(rawMarkReadOnScroll)
        : (cached?.markReadOnScroll ??
          DEFAULT_OFFLINE_GLOBAL_SETTINGS.markReadOnScroll),
    defaultArticleSort:
      rawDefaultSort !== undefined
        ? parseStoredArticleSort(rawDefaultSort)
        : (cached?.defaultArticleSort ??
          DEFAULT_OFFLINE_GLOBAL_SETTINGS.defaultArticleSort),
    defaultFeedFilter:
      rawDefaultFilter !== undefined
        ? parseStoredFeedFilter(rawDefaultFilter)
        : (cached?.defaultFeedFilter ??
          DEFAULT_OFFLINE_GLOBAL_SETTINGS.defaultFeedFilter),
    keywordSpotlights:
      rawKeywordSpotlights !== undefined
        ? parseStoredKeywordSpotlightsSetting(rawKeywordSpotlights)
        : cached?.keywordSpotlights !== undefined
          ? [...cached.keywordSpotlights]
          : [...DEFAULT_OFFLINE_GLOBAL_SETTINGS.keywordSpotlights],
  };
  cachedGlobalSettingsByScope.set(scope, resolved);
  return resolved;
}

export async function getOfflineGlobalSettings(
  userScope: string,
): Promise<OfflineGlobalSettings> {
  const scope = normalizeOfflineScope(userScope);
  return getOfflineGlobalSettingsInternal(scope);
}

export function getCachedOfflineGlobalSettings(
  userScope: string,
): OfflineGlobalSettings | undefined {
  try {
    return cachedGlobalSettingsByScope.get(normalizeOfflineScope(userScope));
  } catch {
    return undefined;
  }
}

export async function persistOfflineGlobalSettings(
  userScope: string,
  settings: Partial<OfflineGlobalSettings>,
): Promise<OfflineGlobalSettings> {
  const generation = clearGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) {
      return DEFAULT_OFFLINE_GLOBAL_SETTINGS;
    }
    const current = await getOfflineGlobalSettingsInternal(scope);
    const next: OfflineGlobalSettings = {
      articleOpenMode:
        typeof settings.articleOpenMode === 'string' && settings.articleOpenMode
          ? settings.articleOpenMode
          : current.articleOpenMode,
      hideOnOpen:
        typeof settings.hideOnOpen === 'boolean'
          ? settings.hideOnOpen
          : current.hideOnOpen,
      markReadOnScroll:
        typeof settings.markReadOnScroll === 'boolean'
          ? settings.markReadOnScroll
          : current.markReadOnScroll,
      defaultArticleSort:
        settings.defaultArticleSort === 'ranked' ||
        settings.defaultArticleSort === 'newest' ||
        settings.defaultArticleSort === 'oldest'
          ? settings.defaultArticleSort
          : current.defaultArticleSort,
      defaultFeedFilter:
        settings.defaultFeedFilter === 'all' ||
        settings.defaultFeedFilter === 'unread'
          ? settings.defaultFeedFilter
          : current.defaultFeedFilter,
      keywordSpotlights:
        settings.keywordSpotlights !== undefined
          ? parseStoredKeywordSpotlightsSetting(settings.keywordSpotlights)
          : [...current.keywordSpotlights],
    };
    cachedGlobalSettingsByScope.set(scope, next);
    await putMetaValues([
      [hideOnOpenMetaKey(scope), next.hideOnOpen ? 'true' : 'false'],
      [
        markReadOnScrollMetaKey(scope),
        next.markReadOnScroll ? 'true' : 'false',
      ],
      [articleOpenModeMetaKey(scope), next.articleOpenMode],
      [defaultArticleSortMetaKey(scope), next.defaultArticleSort],
      [defaultFeedFilterMetaKey(scope), next.defaultFeedFilter],
      [keywordSpotlightsMetaKey(scope), JSON.stringify(next.keywordSpotlights)],
    ]);
    return next;
  });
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
    await putMetaValues([
      [ACTIVE_SCOPE_KEY, scope],
      ['cache-version', OFFLINE_CACHE_VERSION],
    ]);
    if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
      return null;
    }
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
  if (incoming.hide_on_open === true) {
    return 'hide_on_open';
  }
  if (isValidOfflineHideReason(previous?.hide_reason)) {
    return previous.hide_reason;
  }
  return incoming.hide_reason ?? previous?.hide_reason;
}

function sanitizeMatchedFeatures(
  raw: unknown,
): AutoHideAttributionFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const valid: AutoHideAttributionFeature[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const type =
      typeof candidate.type === 'string' ? candidate.type.trim() : '';
    const label =
      typeof candidate.label === 'string' ? candidate.label.trim() : '';
    const contribution =
      typeof candidate.contribution === 'number' &&
      Number.isFinite(candidate.contribution)
        ? candidate.contribution
        : NaN;
    if (!id || !type || !label || !Number.isFinite(contribution)) continue;
    valid.push({
      id,
      type,
      label,
      contribution,
      active: Boolean(candidate.active),
    });
  }
  return valid.length > 0 ? valid : undefined;
}

function sanitizeFilterRuleMatch(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeFilterRuleType(raw: unknown): 'block' | 'keep' | undefined {
  return raw === 'block' || raw === 'keep' ? raw : undefined;
}

function sanitizeFilterRuleScope(raw: unknown): 'global' | 'feed' | undefined {
  return raw === 'global' || raw === 'feed' ? raw : undefined;
}

function areMatchedFeaturesEqual(
  leftInput: AutoHideAttributionFeature[] | null | undefined,
  rightInput: AutoHideAttributionFeature[] | null | undefined,
): boolean {
  const left = leftInput ?? null;
  const right = rightInput ?? null;
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.type !== b.type ||
      a.label !== b.label ||
      a.contribution !== b.contribution ||
      Boolean(a.active) !== Boolean(b.active)
    ) {
      return false;
    }
  }
  return true;
}

function areUserTagsEqual(
  leftInput: string[] | null | undefined,
  rightInput: string[] | null | undefined,
): boolean {
  const left = Array.isArray(leftInput) ? leftInput : [];
  const right = Array.isArray(rightInput) ? rightInput : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function mergeArticleWithPrevious(
  incoming: OfflineArticle,
  previous?: OfflineArticle,
  extra?: Partial<CachedArticle>,
  options?: { authoritativeCheckpoint?: boolean },
): OfflineArticle & { syncedServerStateAt?: number | null } {
  const authoritativeCheckpoint = options?.authoritativeCheckpoint === true;
  const mergedFields = mergeDefinedArticleFields(previous, incoming);
  const withExtra = extra
    ? mergeDefinedArticleFields(mergedFields, extra as OfflineArticle)
    : mergedFields;
  const hideReason = preserveHideReason(
    {
      ...withExtra,
      hide_reason:
        extra && 'hide_reason' in extra
          ? extra.hide_reason
          : incoming.hide_reason,
    },
    previous,
  );
  const {
    matched_features: _droppedMatchedFeatures,
    filter_rule_match: _droppedFilterRuleMatch,
    filter_rule_type: _droppedFilterRuleType,
    filter_rule_scope: _droppedFilterRuleScope,
    ...withExtraBase
  } = withExtra;
  void _droppedMatchedFeatures;
  void _droppedFilterRuleMatch;
  void _droppedFilterRuleType;
  void _droppedFilterRuleScope;
  const rawMatchedFeatures =
    hideReason === 'preference_model'
      ? extra && 'matched_features' in extra
        ? extra.matched_features
        : incoming.matched_features !== undefined
          ? incoming.matched_features
          : previous?.matched_features
      : undefined;
  const matchedFeatures =
    hideReason === 'preference_model'
      ? sanitizeMatchedFeatures(rawMatchedFeatures)
      : undefined;
  const rawFilterRuleMatch =
    hideReason === 'filter_rule'
      ? extra && 'filter_rule_match' in extra
        ? extra.filter_rule_match
        : incoming.filter_rule_match !== undefined
          ? incoming.filter_rule_match
          : previous?.filter_rule_match
      : undefined;
  const filterRuleMatch =
    hideReason === 'filter_rule'
      ? sanitizeFilterRuleMatch(rawFilterRuleMatch)
      : undefined;
  const canInheritPreviousFilterRuleMeta =
    incoming.filter_rule_match === undefined ||
    sanitizeFilterRuleMatch(incoming.filter_rule_match) ===
      sanitizeFilterRuleMatch(previous?.filter_rule_match);
  const rawFilterRuleType =
    filterRuleMatch !== undefined
      ? extra && 'filter_rule_type' in extra
        ? extra.filter_rule_type
        : incoming.filter_rule_type !== undefined
          ? incoming.filter_rule_type
          : canInheritPreviousFilterRuleMeta
            ? previous?.filter_rule_type
            : undefined
      : undefined;
  const filterRuleType =
    filterRuleMatch !== undefined
      ? sanitizeFilterRuleType(rawFilterRuleType)
      : undefined;
  const rawFilterRuleScope =
    filterRuleMatch !== undefined
      ? extra && 'filter_rule_scope' in extra
        ? extra.filter_rule_scope
        : incoming.filter_rule_scope !== undefined
          ? incoming.filter_rule_scope
          : canInheritPreviousFilterRuleMeta
            ? previous?.filter_rule_scope
            : undefined
      : undefined;
  const filterRuleScope =
    filterRuleMatch !== undefined
      ? sanitizeFilterRuleScope(rawFilterRuleScope)
      : undefined;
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
  const nextContent = preserveArticleContent(
    incoming.content,
    previous?.content,
    incoming.body_origin,
    previous?.body_origin,
  );
  const usedIncomingContent =
    typeof incoming.content === 'string' &&
    incoming.content.length > 0 &&
    nextContent === incoming.content;
  const hasNonEmptyContent =
    typeof nextContent === 'string' && nextContent.length > 0;
  let nextBodyOrigin = incoming.body_origin ?? previous?.body_origin;
  if (
    !usedIncomingContent &&
    previous?.content &&
    nextContent === previous.content
  ) {
    nextBodyOrigin =
      previous.body_origin ??
      (incoming.body_origin === 'crawled' ? null : incoming.body_origin);
  } else if (!hasNonEmptyContent && nextBodyOrigin === 'crawled') {
    nextBodyOrigin =
      previous?.body_origin && previous.body_origin !== 'crawled'
        ? previous.body_origin
        : null;
  }
  const nextReadingTimeMinutes =
    !usedIncomingContent &&
    previous?.content &&
    nextContent === previous.content &&
    incoming.reading_time_minutes == null &&
    previous.reading_time_minutes != null
      ? previous.reading_time_minutes
      : incoming.reading_time_minutes !== undefined
        ? incoming.reading_time_minutes
        : previous?.reading_time_minutes;
  const nextAiSummary =
    typeof incoming.ai_summary === 'string' && incoming.ai_summary.trim()
      ? incoming.ai_summary
      : typeof previous?.ai_summary === 'string' && previous.ai_summary.trim()
        ? previous.ai_summary
        : incoming.ai_summary !== undefined
          ? incoming.ai_summary
          : previous?.ai_summary;
  const incomingCheckpointAt =
    typeof incoming.reading_checkpoint_updated_at === 'number' &&
    Number.isFinite(incoming.reading_checkpoint_updated_at)
      ? incoming.reading_checkpoint_updated_at
      : 0;
  const previousCheckpointAt =
    typeof previous?.reading_checkpoint_updated_at === 'number' &&
    Number.isFinite(previous.reading_checkpoint_updated_at)
      ? previous.reading_checkpoint_updated_at
      : 0;
  const preservePreviousCheckpoint =
    !authoritativeCheckpoint &&
    previous !== undefined &&
    typeof previous.reading_progress_ratio === 'number' &&
    Number.isFinite(previous.reading_progress_ratio) &&
    (previousCheckpointAt > incomingCheckpointAt ||
      (incoming.reading_progress_ratio === undefined &&
        incomingCheckpointAt === 0));
  const incomingBaseRankScore =
    extra && 'offline_base_rank_score' in extra
      ? extra.offline_base_rank_score
      : incoming.offline_base_rank_score;
  const incomingRankScore =
    extra && 'offline_rank_score' in extra
      ? extra.offline_rank_score
      : incoming.offline_rank_score;
  const incomingHasBaseRankScore =
    typeof incomingBaseRankScore === 'number' &&
    Number.isFinite(incomingBaseRankScore);
  const incomingHasRankScore =
    typeof incomingRankScore === 'number' && Number.isFinite(incomingRankScore);
  const previousHasBaseRankScore =
    typeof previous?.offline_base_rank_score === 'number' &&
    Number.isFinite(previous.offline_base_rank_score);
  const previousHasRankScore =
    typeof previous?.offline_rank_score === 'number' &&
    Number.isFinite(previous.offline_rank_score);
  // A partial article refresh may change the score inputs without sending
  // the offline scores. Never let an old score override the refreshed input.
  const scoreChanged =
    previous !== undefined &&
    ((withExtra.heuristic_score ?? null) !==
      (previous.heuristic_score ?? null) ||
      (withExtra.combined_score ?? null) !== (previous.combined_score ?? null));
  const storyChanged =
    previous?.offline_story_key != null &&
    previous.offline_story_key !== withExtra.offline_story_key;
  const rankChanged =
    scoreChanged ||
    storyChanged ||
    (previous?.offline_story_leader_id != null &&
      previous.offline_story_leader_id !== withExtra.offline_story_leader_id) ||
    (incomingHasBaseRankScore &&
      incomingBaseRankScore !== previous?.offline_base_rank_score);
  if (!incomingHasBaseRankScore) {
    if (scoreChanged) withExtraBase.offline_base_rank_score = null;
    else if (previousHasBaseRankScore)
      withExtraBase.offline_base_rank_score = previous.offline_base_rank_score;
  }
  if (
    rankChanged &&
    previous?.offline_story_leader_id &&
    incoming.offline_story_leader_id === undefined
  ) {
    withExtraBase.offline_story_leader_id = null;
  }
  // Another copy can lead the story, so its stream score can exceed this
  // article's own score. A partial refresh may only supply the latter.
  const previousHasDiversifiedScore =
    previousHasRankScore &&
    previousHasBaseRankScore &&
    (previous.offline_story_key
      ? previous.offline_rank_score !== previous.offline_base_rank_score
      : (previous.offline_rank_score as number) <
        (previous.offline_base_rank_score as number));
  const isStillUnreadVisible =
    !withExtra.read && matchesOfflineVisibility(withExtra);
  if (rankChanged) {
    if (!incomingHasRankScore) {
      withExtraBase.offline_rank_score =
        withExtraBase.offline_base_rank_score ?? null;
    }
  } else if (
    previousHasRankScore &&
    (!incomingHasRankScore ||
      (!incomingHasBaseRankScore &&
        isStillUnreadVisible &&
        previousHasDiversifiedScore))
  ) {
    withExtraBase.offline_rank_score = previous.offline_rank_score;
  }
  return {
    ...withExtraBase,
    content: nextContent,
    ...(nextAiSummary !== undefined ? { ai_summary: nextAiSummary } : {}),
    ...(nextBodyOrigin !== undefined ? { body_origin: nextBodyOrigin } : {}),
    ...(nextReadingTimeMinutes !== undefined
      ? { reading_time_minutes: nextReadingTimeMinutes }
      : {}),
    ...(savedAt !== undefined ? { saved_at: savedAt } : {}),
    ...(hideReason !== undefined ? { hide_reason: hideReason } : {}),
    ...(matchedFeatures !== undefined
      ? { matched_features: matchedFeatures }
      : {}),
    ...(filterRuleMatch !== undefined
      ? {
          filter_rule_match: filterRuleMatch,
          ...(filterRuleType !== undefined
            ? { filter_rule_type: filterRuleType }
            : {}),
          ...(filterRuleScope !== undefined
            ? { filter_rule_scope: filterRuleScope }
            : {}),
        }
      : {}),
    ...(stateChangedAt !== undefined
      ? { state_changed_at: stateChangedAt }
      : {}),
    ...(preservePreviousCheckpoint
      ? {
          reading_progress_ratio: previous.reading_progress_ratio,
          reading_checkpoint_heading_id:
            previous.reading_checkpoint_heading_id ?? null,
          reading_checkpoint_heading_text:
            previous.reading_checkpoint_heading_text ?? null,
          reading_checkpoint_updated_at:
            previous.reading_checkpoint_updated_at ?? null,
        }
      : authoritativeCheckpoint
        ? {
            reading_progress_ratio: incoming.reading_progress_ratio ?? null,
            reading_checkpoint_heading_id:
              incoming.reading_checkpoint_heading_id ?? null,
            reading_checkpoint_heading_text:
              incoming.reading_checkpoint_heading_text ?? null,
            reading_checkpoint_updated_at:
              incoming.reading_checkpoint_updated_at ?? null,
          }
        : {}),
    ...(syncedServerStateAt !== undefined ? { syncedServerStateAt } : {}),
  };
}

function applyProtectedOnlineSave<T extends OfflineArticle>(
  merged: T,
  key: string,
  onlineSaveKeys: ReadonlySet<string>,
  previous?: OfflineArticle,
): T {
  if (!onlineSaveKeys.has(key)) {
    return merged;
  }
  const savedAt =
    typeof merged.saved_at === 'number' && Number.isFinite(merged.saved_at)
      ? merged.saved_at
      : typeof previous?.saved_at === 'number' &&
          Number.isFinite(previous.saved_at)
        ? previous.saved_at
        : (merged.saved_at ?? previous?.saved_at);
  return {
    ...merged,
    saved: true,
    ...(savedAt !== undefined ? { saved_at: savedAt } : {}),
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

function arePreBoostStatesEqual(
  leftInput: OfflinePreBoostState | null | undefined,
  rightInput: OfflinePreBoostState | null | undefined,
): boolean {
  const left = leftInput ?? null;
  const right = rightInput ?? null;
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    Boolean(left.hidden) === Boolean(right.hidden) &&
    (left.hide_on_open ?? null) === (right.hide_on_open ?? null) &&
    (left.hide_reason ?? null) === (right.hide_reason ?? null) &&
    (left.rejected ?? null) === (right.rejected ?? null) &&
    Boolean(left.thumbs_down) === Boolean(right.thumbs_down)
  );
}

function capturePreBoostState(article: OfflineArticle): OfflinePreBoostState {
  const hidden = Boolean(article.hidden);
  const thumbsDown = Boolean(article.thumbs_down);
  const rejected =
    article.rejected !== undefined && article.rejected !== null
      ? Boolean(article.rejected || thumbsDown)
      : thumbsDown
        ? true
        : null;
  const hideOnOpen =
    article.hide_on_open !== undefined && article.hide_on_open !== null
      ? Boolean(article.hide_on_open)
      : null;
  const hideReason: OfflineHideReason | null =
    !hidden && !thumbsDown && !rejected
      ? null
      : thumbsDown || rejected
        ? 'rejected'
        : isValidOfflineHideReason(article.hide_reason)
          ? article.hide_reason
          : hideOnOpen
            ? 'hide_on_open'
            : null;
  return {
    hidden,
    hide_on_open: hideOnOpen,
    hide_reason: hideReason,
    rejected,
    thumbs_down: thumbsDown,
  };
}

function restorePreBoostVisibility(
  article: OfflineArticle,
  preBoost: OfflinePreBoostState,
): OfflineArticle {
  const next: OfflineArticle = {
    ...article,
    hidden: preBoost.hidden,
    thumbs_down: preBoost.thumbs_down,
    ...(preBoost.hide_on_open !== null && preBoost.hide_on_open !== undefined
      ? { hide_on_open: preBoost.hide_on_open }
      : article.hide_on_open !== undefined
        ? { hide_on_open: false }
        : {}),
    ...(preBoost.rejected !== null && preBoost.rejected !== undefined
      ? { rejected: preBoost.rejected }
      : article.rejected !== undefined
        ? { rejected: preBoost.thumbs_down }
        : {}),
    ...(preBoost.hide_reason !== null && preBoost.hide_reason !== undefined
      ? { hide_reason: preBoost.hide_reason }
      : article.hide_reason !== undefined
        ? { hide_reason: null }
        : {}),
  };
  if (next.history_cached !== undefined) {
    next.history_cached =
      !next.saved && matchesOfflineVisibility(next, 'history')
        ? Boolean(next.history_cached)
        : false;
  }
  return next;
}

function makeCachedArticle(
  scope: string,
  article: OfflineArticle & {
    syncedServerStateAt?: number | null;
    preBoostState?: OfflinePreBoostState | null;
    mirroredOutboxSequence?: number | null;
  },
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
    (previous.ai_summary ?? null) !== (next.ai_summary ?? null) ||
    (previous.content ?? null) !== (next.content ?? null) ||
    (previous.body_origin ?? null) !== (next.body_origin ?? null) ||
    (previous.image_url ?? null) !== (next.image_url ?? null) ||
    (previous.enclosure_url ?? null) !== (next.enclosure_url ?? null) ||
    (previous.enclosure_type ?? null) !== (next.enclosure_type ?? null) ||
    (previous.enclosure_kind ?? null) !== (next.enclosure_kind ?? null) ||
    (previous.enclosure_length ?? null) !== (next.enclosure_length ?? null) ||
    (previous.enclosure_duration_seconds ?? null) !==
      (next.enclosure_duration_seconds ?? null) ||
    (previous.language ?? null) !== (next.language ?? null) ||
    (previous.categories ?? null) !== (next.categories ?? null) ||
    !areUserTagsEqual(previous.user_tags, next.user_tags) ||
    (previous.note === undefined) !== (next.note === undefined) ||
    (previous.note ?? null) !== (next.note ?? null) ||
    (previous.note_updated_at === undefined) !==
      (next.note_updated_at === undefined) ||
    (previous.note_updated_at ?? null) !== (next.note_updated_at ?? null) ||
    (previous.published_at ?? null) !== (next.published_at ?? null) ||
    (previous.fetched_at ?? null) !== (next.fetched_at ?? null) ||
    (previous.updated_at ?? null) !== (next.updated_at ?? null) ||
    (previous.feed_id ?? null) !== (next.feed_id ?? null) ||
    (previous.feed_title ?? null) !== (next.feed_title ?? null) ||
    (previous.feed_url ?? null) !== (next.feed_url ?? null) ||
    (previous.feed_site_url ?? null) !== (next.feed_site_url ?? null) ||
    (previous.feed_category ?? null) !== (next.feed_category ?? null) ||
    (previous.feed_language ?? null) !== (next.feed_language ?? null) ||
    (previous.feed_open_mode ?? null) !== (next.feed_open_mode ?? null) ||
    (previous.feed_default_sort ?? null) !== (next.feed_default_sort ?? null) ||
    (previous.feed_audio_playback_rate ?? null) !==
      (next.feed_audio_playback_rate ?? null) ||
    (previous.feed_audio_skip_intro_secs ?? null) !==
      (next.feed_audio_skip_intro_secs ?? null) ||
    (previous.feed_audio_skip_outro_secs ?? null) !==
      (next.feed_audio_skip_outro_secs ?? null) ||
    (previous.feed_enabled ?? null) !== (next.feed_enabled ?? null) ||
    (previous.feed_hide_globally ?? null) !==
      (next.feed_hide_globally ?? null) ||
    (previous.snoozed_until ?? null) !== (next.snoozed_until ?? null) ||
    (previous.feed_snoozed_until ?? null) !==
      (next.feed_snoozed_until ?? null) ||
    (previous.cleared_at ?? null) !== (next.cleared_at ?? null) ||
    Boolean(previous.read) !== Boolean(next.read) ||
    (previous.read_at ?? null) !== (next.read_at ?? null) ||
    Boolean(previous.saved) !== Boolean(next.saved) ||
    (previous.saved_at ?? null) !== (next.saved_at ?? null) ||
    Boolean(previous.hidden) !== Boolean(next.hidden) ||
    Boolean(previous.hide_on_open) !== Boolean(next.hide_on_open) ||
    Boolean(previous.history_cached) !== Boolean(next.history_cached) ||
    (previous.rejected ?? null) !== (next.rejected ?? null) ||
    Boolean(previous.thumbs_up) !== Boolean(next.thumbs_up) ||
    (previous.boosted ?? null) !== (next.boosted ?? null) ||
    Boolean(previous.thumbs_down) !== Boolean(next.thumbs_down) ||
    (previous.hide_reason ?? null) !== (next.hide_reason ?? null) ||
    !areMatchedFeaturesEqual(
      previous.matched_features,
      next.matched_features,
    ) ||
    (previous.filter_rule_match ?? null) !== (next.filter_rule_match ?? null) ||
    (previous.filter_rule_type ?? null) !== (next.filter_rule_type ?? null) ||
    (previous.filter_rule_scope ?? null) !== (next.filter_rule_scope ?? null) ||
    (previous.state_changed_at ?? null) !== (next.state_changed_at ?? null) ||
    (previous.reading_time_minutes ?? null) !==
      (next.reading_time_minutes ?? null) ||
    (previous.reading_progress_ratio ?? null) !==
      (next.reading_progress_ratio ?? null) ||
    (previous.reading_checkpoint_heading_id ?? null) !==
      (next.reading_checkpoint_heading_id ?? null) ||
    (previous.reading_checkpoint_heading_text ?? null) !==
      (next.reading_checkpoint_heading_text ?? null) ||
    (previous.reading_checkpoint_updated_at ?? null) !==
      (next.reading_checkpoint_updated_at ?? null) ||
    (previous.heuristic_score ?? null) !== (next.heuristic_score ?? null) ||
    (previous.combined_score ?? null) !== (next.combined_score ?? null) ||
    (previous.offline_story_key ?? null) !== (next.offline_story_key ?? null) ||
    (previous.offline_story_leader_id ?? null) !==
      (next.offline_story_leader_id ?? null) ||
    (previous.offline_base_rank_score ?? null) !==
      (next.offline_base_rank_score ?? null) ||
    (previous.offline_rank_score ?? null) !==
      (next.offline_rank_score ?? null) ||
    Boolean(previous.local_only) !== Boolean(next.local_only) ||
    (previous.syncedServerStateAt ?? null) !==
      (next.syncedServerStateAt ?? null) ||
    !arePreBoostStatesEqual(previous.preBoostState, next.preBoostState) ||
    (previous.mirroredOutboxSequence ?? null) !==
      (next.mirroredOutboxSequence ?? null)
  );
}

function normalizeArticleFlags<T extends OfflineArticle>(article: T): T {
  const {
    title_highlight: _titleHighlight,
    summary_highlight: _summaryHighlight,
    content_highlight: _contentHighlight,
    feed_title_highlight: _feedTitleHighlight,
    author_highlight: _authorHighlight,
    category_highlight: _categoryHighlight,
    preBoostState: rawPreBoostState,
    matched_features: rawMatchedFeatures,
    filter_rule_match: rawFilterRuleMatch,
    filter_rule_type: rawFilterRuleType,
    filter_rule_scope: rawFilterRuleScope,
    ...rest
  } = article as T & {
    title_highlight?: unknown;
    summary_highlight?: unknown;
    content_highlight?: unknown;
    feed_title_highlight?: unknown;
    author_highlight?: unknown;
    category_highlight?: unknown;
    preBoostState?: OfflinePreBoostState | null;
    matched_features?: unknown;
    filter_rule_match?: unknown;
    filter_rule_type?: unknown;
    filter_rule_scope?: unknown;
  };
  void _titleHighlight;
  void _summaryHighlight;
  void _contentHighlight;
  void _feedTitleHighlight;
  void _authorHighlight;
  void _categoryHighlight;

  const hidden = Boolean(article.hidden);
  const thumbsDown = Boolean(article.thumbs_down);
  const rejected = Boolean(article.rejected || thumbsDown);
  const hasHideReason = article.hide_reason !== undefined;
  const normalizedHideReason: OfflineHideReason | null =
    !hidden && !thumbsDown && !rejected
      ? null
      : thumbsDown || rejected
        ? 'rejected'
        : isValidOfflineHideReason(article.hide_reason)
          ? article.hide_reason
          : null;
  const normalizedMatchedFeatures =
    normalizedHideReason === 'preference_model'
      ? sanitizeMatchedFeatures(rawMatchedFeatures)
      : undefined;
  const normalizedFilterRuleMatch =
    normalizedHideReason === 'filter_rule'
      ? sanitizeFilterRuleMatch(rawFilterRuleMatch)
      : undefined;
  const normalizedFilterRuleType =
    normalizedFilterRuleMatch !== undefined
      ? sanitizeFilterRuleType(rawFilterRuleType)
      : undefined;
  const normalizedFilterRuleScope =
    normalizedFilterRuleMatch !== undefined
      ? sanitizeFilterRuleScope(rawFilterRuleScope)
      : undefined;
  const normalizedPreBoost: OfflinePreBoostState | undefined = rawPreBoostState
    ? {
        hidden: Boolean(rawPreBoostState.hidden),
        hide_on_open:
          rawPreBoostState.hide_on_open !== undefined &&
          rawPreBoostState.hide_on_open !== null
            ? Boolean(rawPreBoostState.hide_on_open)
            : null,
        hide_reason: isValidOfflineHideReason(rawPreBoostState.hide_reason)
          ? rawPreBoostState.hide_reason
          : null,
        rejected:
          rawPreBoostState.rejected !== undefined &&
          rawPreBoostState.rejected !== null
            ? Boolean(rawPreBoostState.rejected)
            : null,
        thumbs_down: Boolean(rawPreBoostState.thumbs_down),
      }
    : undefined;

  return {
    ...(rest as T),
    ...(normalizedPreBoost !== undefined
      ? { preBoostState: normalizedPreBoost }
      : {}),
    ...(article.feed_default_sort !== undefined
      ? {
          feed_default_sort: normalizeOptionalArticleSort(
            article.feed_default_sort,
          ),
        }
      : {}),
    ...(article.feed_enabled !== undefined && article.feed_enabled !== null
      ? { feed_enabled: Boolean(article.feed_enabled) }
      : {}),
    ...(article.feed_hide_globally !== undefined &&
    article.feed_hide_globally !== null
      ? { feed_hide_globally: Boolean(article.feed_hide_globally) }
      : {}),
    ...(article.snoozed_until !== undefined
      ? {
          snoozed_until:
            typeof article.snoozed_until === 'number' &&
            Number.isFinite(article.snoozed_until)
              ? article.snoozed_until
              : null,
        }
      : {}),
    ...(article.feed_snoozed_until !== undefined
      ? {
          feed_snoozed_until:
            typeof article.feed_snoozed_until === 'number' &&
            Number.isFinite(article.feed_snoozed_until)
              ? article.feed_snoozed_until
              : null,
        }
      : {}),
    ...(article.boosted !== undefined && article.boosted !== null
      ? { boosted: Boolean(article.boosted) }
      : {}),
    ...(article.hide_on_open !== undefined && article.hide_on_open !== null
      ? { hide_on_open: Boolean(article.hide_on_open) }
      : {}),
    ...(article.history_cached !== undefined && article.history_cached !== null
      ? { history_cached: Boolean(article.history_cached) }
      : {}),
    ...(article.boosted !== undefined && article.boosted !== null
      ? { boosted: Boolean(article.boosted) }
      : {}),
    ...(article.rejected !== undefined && article.rejected !== null
      ? { rejected }
      : thumbsDown
        ? { rejected: true }
        : {}),
    ...(hasHideReason ? { hide_reason: normalizedHideReason } : {}),
    ...(normalizedMatchedFeatures !== undefined
      ? { matched_features: normalizedMatchedFeatures }
      : {}),
    ...(normalizedFilterRuleMatch !== undefined
      ? {
          filter_rule_match: normalizedFilterRuleMatch,
          ...(normalizedFilterRuleType !== undefined
            ? { filter_rule_type: normalizedFilterRuleType }
            : {}),
          ...(normalizedFilterRuleScope !== undefined
            ? { filter_rule_scope: normalizedFilterRuleScope }
            : {}),
        }
      : {}),
    read: Boolean(article.read),
    saved: Boolean(article.saved),
    hidden,
    thumbs_up: Boolean(article.thumbs_up),
    thumbs_down: thumbsDown,
  };
}

function getArticleRankScore(
  article: OfflineArticle,
  useBase = false,
): number | null {
  if (
    useBase &&
    typeof article.offline_base_rank_score === 'number' &&
    Number.isFinite(article.offline_base_rank_score)
  ) {
    return article.offline_base_rank_score;
  }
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

function streamRankScore(
  article: CachedArticle,
  options?: GetCachedArticlesOptions,
  cachedIds?: ReadonlySet<string>,
): number | null {
  // The chosen copy can stand in for an uncached global leader. If that
  // leader was cached but lost its slot, or this is a scoped view, the
  // global score no longer describes the chosen copy.
  const leader = article.offline_story_leader_id;
  const lostLeader =
    cachedIds &&
    leader &&
    leader !== article.id &&
    (article.read ||
      normalizeCategoryKey(options?.category) ||
      cachedIds.has(leader));
  const useBase = Boolean(
    article.offline_story_key && (options?.feedId || lostLeader),
  );
  return getArticleRankScore(article, useBase);
}

function sortArticles(
  a: CachedArticle,
  b: CachedArticle,
  options?: GetCachedArticlesOptions,
  cachedIds?: ReadonlySet<string>,
): number {
  const aScore = streamRankScore(a, options, cachedIds);
  const bScore = streamRankScore(b, options, cachedIds);
  if (options?.visibleOnly || aScore !== null || bScore !== null) {
    // Visible views have already applied their feed or category scope.
    const aUnread = Number(
      !a.read && (options?.visibleOnly || matchesOfflineVisibility(a, options)),
    );
    const bUnread = Number(
      !b.read && (options?.visibleOnly || matchesOfflineVisibility(b, options)),
    );
    if (aUnread !== bUnread) return bUnread - aUnread;
    const scoreDiff = (bScore ?? -Infinity) - (aScore ?? -Infinity);
    if (scoreDiff) return scoreDiff;
  }
  const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
  const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
  return bDate - aDate || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

function getSavedSortTimestamp(article: CachedArticle): number {
  return (
    article.saved_at ??
    article.updated_at ??
    article.fetched_at ??
    article.updatedAt
  );
}

function sortSavedArticlesByRank(a: CachedArticle, b: CachedArticle): number {
  const aScore = getArticleRankScore(a, true);
  const bScore = getArticleRankScore(b, true);
  if (aScore !== null || bScore !== null) {
    const scoreDiff = (bScore ?? -Infinity) - (aScore ?? -Infinity);
    if (scoreDiff !== 0) return scoreDiff;
  }
  const aDate = getSavedSortTimestamp(a);
  const bDate = getSavedSortTimestamp(b);
  return bDate - aDate || b.id.localeCompare(a.id);
}

function compareCachedArticlesBySort(
  a: CachedArticle,
  b: CachedArticle,
  sort: OfflineArticleSort,
  options: GetCachedArticlesOptions,
  cachedIds?: ReadonlySet<string>,
): number {
  if (options.savedOnly) {
    if (sort === 'ranked') {
      return sortSavedArticlesByRank(a, b);
    }
    const aDate = getSavedSortTimestamp(a);
    const bDate = getSavedSortTimestamp(b);
    if (sort === 'oldest') {
      return aDate - bDate || a.id.localeCompare(b.id);
    }
    return bDate - aDate || b.id.localeCompare(a.id);
  }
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
  return sortArticles(a, b, options, cachedIds);
}

// Pick a copy independently of the final order. Both chronological directions
// use the newest copy. Only the ranked stream prefers an unread, higher-scoring copy.
function compareStoryCopies(
  a: CachedArticle,
  b: CachedArticle,
  sort: OfflineArticleSort,
): number {
  if (sort === 'ranked') {
    const readDiff = Number(Boolean(a.read)) - Number(Boolean(b.read));
    if (readDiff) return readDiff;
    const rankDiff =
      (getArticleRankScore(b, true) ?? -Infinity) -
      (getArticleRankScore(a, true) ?? -Infinity);
    if (rankDiff) return rankDiff;
  }
  return (
    (b.published_at ?? b.fetched_at ?? 0) -
      (a.published_at ?? a.fetched_at ?? 0) ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

function secondaryStoryCopies(
  articles: CachedArticle[],
  sort: OfflineArticleSort,
  retained: CachedArticle[] = [],
): Set<CachedArticle> {
  const covered = new Set(
    retained
      .filter((a) => !a.read && matchesOfflineVisibility(a))
      .map((a) => a.offline_story_key),
  );
  const leaders = new Map<string, CachedArticle>();
  const copies = new Set<CachedArticle>();
  for (const article of articles) {
    const key = article.offline_story_key;
    if (!key) continue;
    const leader = leaders.get(key);
    if (
      covered.has(key) ||
      (leader && compareStoryCopies(leader, article, sort) <= 0)
    ) {
      copies.add(article);
    } else {
      if (leader) copies.add(leader);
      leaders.set(key, article);
    }
  }
  return copies;
}

function isActiveOutboxMutation(mutation: OfflineMutation): boolean {
  return (
    mutation.state === 'pending' ||
    mutation.state === 'processing' ||
    (mutation.state === 'blocked' && mutation.blockedStatus === 401)
  );
}

function isRetainedMissingSave(mutation: OfflineMutation): boolean {
  return (
    mutation.type === 'save' &&
    (mutation.state === 'pending' || mutation.state === 'blocked') &&
    mutation.blockedStatus === 404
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
        mutation.scope === scope &&
        (isActiveOutboxMutation(mutation) || isRetainedMissingSave(mutation)),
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

function hasActiveBoostMutation(
  articleId: string,
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
): boolean {
  const bucket = activeByArticleId.get(articleId);
  return Boolean(bucket?.some((mutation) => mutation.type === 'boost'));
}

function applyPendingIntentFromIndex<T extends OfflineArticle>(
  article: T,
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
  defaultHideOnOpen = DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen,
): T {
  const articleMutations = activeByArticleId.get(article.id);
  if (!articleMutations || articleMutations.length === 0) {
    return article;
  }
  return articleMutations.reduce(
    (current, mutation) =>
      applyMutationToArticle(current, mutation.type, {
        hideOnOpen: mutation.hideOnOpen ?? defaultHideOnOpen,
        timestamp: mutation.queuedAt,
        checkpoint: mutation.checkpoint,
      }) as T,
    article,
  );
}

function sortHistoryArticles(a: CachedArticle, b: CachedArticle): number {
  const aRead = a.read_at ?? a.updated_at ?? a.fetched_at ?? a.updatedAt ?? 0;
  const bRead = b.read_at ?? b.updated_at ?? b.fetched_at ?? b.updatedAt ?? 0;
  return bRead - aRead || b.id.localeCompare(a.id);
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

function estimateArticleBodyBytes(article: {
  content?: string | null;
}): number {
  if (typeof article.content !== 'string' || article.content.length === 0) {
    return 0;
  }
  return article.content.length * 2;
}

function trimArticles(
  records: CachedArticle[],
  limits: ReturnType<typeof normalizeLimits>,
  protectedSavedKeys: Set<string> = new Set(),
  pendingArticleKeys: Set<string> = new Set(),
  pendingVisibleKeys: Set<string> = pendingArticleKeys,
  transientOnlineSaveKeys: ReadonlySet<string> = new Set(),
): CachedArticle[] {
  const savedArticles = records
    .filter((article) => article.saved === true)
    .sort(sortSavedArticles);
  const transientOnlineSaved = savedArticles.filter(
    (article) =>
      transientOnlineSaveKeys.has(article.key) &&
      protectedSavedKeys.has(article.key),
  );
  const transientKeySet = new Set(
    transientOnlineSaved.map((article) => article.key),
  );
  const protectedSaved = savedArticles
    .filter(
      (article) =>
        protectedSavedKeys.has(article.key) &&
        !transientKeySet.has(article.key),
    )
    .slice(0, limits.savedArticles);
  const otherSaved = savedArticles
    .filter((article) => !protectedSavedKeys.has(article.key))
    .slice(0, Math.max(0, limits.savedArticles - protectedSaved.length));
  const saved = [...transientOnlineSaved, ...protectedSaved, ...otherSaved];
  const nonSaved = records.filter((article) => article.saved !== true);
  const historyPool = nonSaved
    .filter(
      (article) =>
        article.history_cached === true &&
        matchesOfflineVisibility(article, 'history'),
    )
    .sort(sortHistoryArticles);
  const history = historyPool.slice(0, limits.historyArticles);
  const historyKeys = new Set(historyPool.map((article) => article.key));
  const afterHistory = nonSaved.filter(
    (article) => !historyKeys.has(article.key),
  );
  const recoveryPool = afterHistory.filter(isCachedRecoveryCandidate);
  const protectedRecovery = recoveryPool
    .filter((article) => pendingArticleKeys.has(article.key))
    .sort(sortRecoveryArticles)
    .slice(0, limits.recoveryArticles);
  const restRecovery = recoveryPool
    .filter((article) => !pendingArticleKeys.has(article.key))
    .sort(sortRecoveryArticles)
    .slice(0, Math.max(0, limits.recoveryArticles - protectedRecovery.length));
  const recoveryCandidates = [...protectedRecovery, ...restRecovery];

  const visiblePool = afterHistory.filter(
    (article) => !isCachedRecoveryCandidate(article),
  );
  const protectedVisible = visiblePool
    .filter((article) => pendingVisibleKeys.has(article.key))
    .sort(sortArticles)
    .slice(0, limits.articles);
  const remainingVisible = visiblePool.filter(
    (article) => !pendingVisibleKeys.has(article.key),
  );
  const unreadVisible = remainingVisible.filter(
    (article) => !article.read && matchesOfflineVisibility(article),
  );
  // Keep other copies for feed views when space permits. Saved and pending
  // articles already have a slot, so do not allocate a second one first.
  const copies = secondaryStoryCopies(unreadVisible, 'ranked', [
    ...saved,
    ...protectedVisible,
  ]);
  unreadVisible.sort(
    (a, b) =>
      Number(copies.has(a)) - Number(copies.has(b)) || sortArticles(a, b),
  );
  const restVisible = remainingVisible
    .filter((article) => article.read || !matchesOfflineVisibility(article))
    .sort(sortArticles);
  const recent = [...protectedVisible, ...unreadVisible, ...restVisible].slice(
    0,
    limits.articles,
  );
  const kept = [...saved, ...recent, ...history, ...recoveryCandidates];

  let totalBodyBytes = 0;
  for (const article of kept) {
    totalBodyBytes += estimateArticleBodyBytes(article);
  }
  if (totalBodyBytes <= limits.articleBodyBytes) {
    return kept;
  }

  const protectedBodyKeys = new Set<string>([
    ...protectedSavedKeys,
    ...transientOnlineSaveKeys,
    ...pendingArticleKeys,
  ]);
  for (const article of saved) {
    protectedBodyKeys.add(article.key);
  }

  const strippedKeys = new Set<string>();
  const stripCandidatesInOrder = [
    ...[...restRecovery]
      .filter((article) => !protectedBodyKeys.has(article.key))
      .reverse(),
    ...[...history]
      .filter((article) => !protectedBodyKeys.has(article.key))
      .reverse(),
    ...[...recent]
      .filter(
        (article) =>
          !protectedBodyKeys.has(article.key) && Boolean(article.read),
      )
      .reverse(),
    ...[...recent]
      .filter((article) => !protectedBodyKeys.has(article.key) && !article.read)
      .reverse(),
  ];

  for (const candidate of stripCandidatesInOrder) {
    if (totalBodyBytes <= limits.articleBodyBytes) break;
    if (strippedKeys.has(candidate.key)) continue;
    const bodyBytes = estimateArticleBodyBytes(candidate);
    if (bodyBytes === 0) continue;
    strippedKeys.add(candidate.key);
    totalBodyBytes -= bodyBytes;
  }

  if (strippedKeys.size === 0) {
    return kept;
  }

  return kept.map((article) =>
    strippedKeys.has(article.key) ? { ...article, content: null } : article,
  );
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
        (isActiveOutboxMutation(candidate) ||
          isRetainedMissingSave(candidate)) &&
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
          mutation.scope === scope &&
          (isActiveOutboxMutation(mutation) || isRetainedMissingSave(mutation)),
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
          !isActiveOutboxMutation(mutation) &&
          !isRetainedMissingSave(mutation),
      )
      .map((mutation) => mutation.articleId),
  );
}

function getPendingReadingCheckpointArticleIds(
  scope: string,
  mutations: OfflineMutation[],
): Set<string> {
  return new Set(
    mutations
      .filter(
        (mutation) =>
          mutation.scope === scope &&
          isActiveOutboxMutation(mutation) &&
          mutation.type === 'reading_checkpoint',
      )
      .map((mutation) => mutation.articleId),
  );
}

function getProtectedSavedKeys(
  existing: CachedArticle[],
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
  pendingSaveKeys: Set<string>,
  failedSaveIds: ReadonlySet<string> = new Set(),
  onlineSaveKeys?: ReadonlySet<string>,
  defaultHideOnOpen = DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen,
): Set<string> {
  const protectedKeys = new Set(pendingSaveKeys);
  if (onlineSaveKeys) {
    const existingByKey = new Map(
      existing.map((article) => [article.key, article]),
    );
    for (const key of onlineSaveKeys) {
      const existingArticle = existingByKey.get(key);
      if (existingArticle) {
        const resolved = applyPendingIntentFromIndex(
          { ...existingArticle, saved: true },
          activeByArticleId,
          defaultHideOnOpen,
        );
        if (resolved.saved === true) {
          protectedKeys.add(key);
        }
      } else {
        protectedKeys.add(key);
      }
    }
  }
  for (const article of existing) {
    if (article.local_only !== true) continue;
    if (failedSaveIds.has(article.id) && !pendingSaveKeys.has(article.key)) {
      continue;
    }
    const resolved = applyPendingIntentFromIndex(
      article,
      activeByArticleId,
      defaultHideOnOpen,
    );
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
  const { hideOnOpen: defaultHideOnOpen } =
    await getOfflineGlobalSettingsInternal(scope);
  const existing = await getScopedArticles(scope);
  const pending = await getAllRecords<OfflineMutation>('outbox');
  const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
  const pendingSaveIds = getPendingSaveArticleIds(scope, pending);
  const failedSaveIds = getFailedSaveArticleIds(scope, pending);
  const onlineSaveKeys = getProtectedOnlineSaveKeys(scope);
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
    const isOnlineSaved = onlineSaveKeys.has(article.key);
    const resolved = applyPendingIntentFromIndex(
      isOnlineSaved ? { ...article, saved: true } : article,
      activeByArticleId,
      defaultHideOnOpen,
    );
    const isProtectedLocal =
      article.local_only === true && !failedSaveIds.has(article.id);
    if (
      resolved.saved === true &&
      (pendingSaveIds.has(article.id) || isProtectedLocal || isOnlineSaved) &&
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

interface QuotaEvictionOptions {
  protectedArticleKeys?: ReadonlySet<string>;
  excludeDigestKeys?: ReadonlySet<string>;
}

interface QuotaEvictionResult {
  freed: boolean;
  deletedArticleKeys: Set<string>;
  strippedArticleKeys: Set<string>;
  deletedDigestKeys: Set<string>;
}

function isHistoryOrRecoveryEvictionCandidate(article: CachedArticle): boolean {
  return (
    isCachedRecoveryCandidate(article) ||
    (article.history_cached === true &&
      matchesOfflineVisibility(article, 'history'))
  );
}

function sortOldestEvictionCandidate(
  a: CachedArticle,
  b: CachedArticle,
): number {
  const aTime =
    a.read_at ??
    a.state_changed_at ??
    a.published_at ??
    a.fetched_at ??
    a.updatedAt ??
    0;
  const bTime =
    b.read_at ??
    b.state_changed_at ??
    b.published_at ??
    b.fetched_at ??
    b.updatedAt ??
    0;
  return aTime - bTime || a.id.localeCompare(b.id);
}

async function getProtectedEvictionKeys(
  scope: string,
  articles: CachedArticle[],
  extraProtectedKeys?: ReadonlySet<string>,
): Promise<Set<string>> {
  const pending = await getAllRecords<OfflineMutation>('outbox');
  const { hideOnOpen: defaultHideOnOpen } =
    await getOfflineGlobalSettingsInternal(scope);
  const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
  const pendingSaveKeys = getPendingSaveKeys(scope, pending);
  const pendingArticleKeys = getPendingArticleKeys(scope, pending);
  const failedSaveIds = getFailedSaveArticleIds(scope, pending);
  const onlineSaveKeys = getProtectedOnlineSaveKeys(scope);
  const protectedSavedKeys = getProtectedSavedKeys(
    articles,
    activeByArticleId,
    pendingSaveKeys,
    failedSaveIds,
    onlineSaveKeys,
    defaultHideOnOpen,
  );
  const protectedKeys = new Set<string>([
    ...protectedSavedKeys,
    ...pendingArticleKeys,
    ...(extraProtectedKeys ?? []),
  ]);
  for (const article of articles) {
    if (article.saved === true) {
      protectedKeys.add(article.key);
    }
  }
  return protectedKeys;
}

async function evictCachedDataForQuotaInternal(
  scope: string,
  pass: number,
  options: QuotaEvictionOptions = {},
): Promise<QuotaEvictionResult> {
  const deletedArticleKeys = new Set<string>();
  const strippedArticleKeys = new Set<string>();
  const deletedDigestKeys = new Set<string>();
  let freed = false;
  let articlesModified = false;
  const evictAllRemaining = pass >= MAX_QUOTA_EVICTION_PASSES;

  const articles = await getScopedArticles(scope);
  const protectedKeys = await getProtectedEvictionKeys(
    scope,
    articles,
    options.protectedArticleKeys,
  );
  const isEvictableArticle = (article: CachedArticle): boolean =>
    article.saved !== true && !protectedKeys.has(article.key);

  // Tier 1: oldest non-saved history and recovery articles
  const historyAndRecovery = articles
    .filter(
      (article) =>
        isEvictableArticle(article) &&
        isHistoryOrRecoveryEvictionCandidate(article),
    )
    .sort(sortOldestEvictionCandidate);
  if (historyAndRecovery.length > 0) {
    const keysToDelete = historyAndRecovery.map((article) => article.key);
    await replaceRecords('articles', [], keysToDelete);
    for (const key of keysToDelete) deletedArticleKeys.add(key);
    freed = true;
    articlesModified = true;
    if (!evictAllRemaining) {
      notifyOfflineArticlesChanged();
      return {
        freed,
        deletedArticleKeys,
        strippedArticleKeys,
        deletedDigestKeys,
      };
    }
  }

  // Tier 2: HTML content bodies from non-saved read articles
  const readWithBodies = articles
    .filter(
      (article) =>
        !deletedArticleKeys.has(article.key) &&
        isEvictableArticle(article) &&
        Boolean(article.read) &&
        estimateArticleBodyBytes(article) > 0,
    )
    .sort(sortOldestEvictionCandidate);
  if (readWithBodies.length > 0) {
    const stripped = readWithBodies.map((article) => ({
      ...article,
      content: null,
    }));
    try {
      await replaceRecords('articles', stripped, []);
      for (const article of stripped) strippedArticleKeys.add(article.key);
      freed = true;
      articlesModified = true;
      if (!evictAllRemaining) {
        notifyOfflineArticlesChanged();
        return {
          freed,
          deletedArticleKeys,
          strippedArticleKeys,
          deletedDigestKeys,
        };
      }
    } catch {
      // If stripping bodies cannot commit under zero quota, continue to delete tiers.
    }
  }

  // Tier 3: oldest digests
  const scopedDigests = (await getAllRecords<CachedDigest>('digests'))
    .filter(
      (item) =>
        item.scope === scope &&
        item.cacheVersion === OFFLINE_CACHE_VERSION &&
        (evictAllRemaining || !options.excludeDigestKeys?.has(item.key)),
    )
    .sort((a, b) => sortCachedDigests(b, a));
  if (scopedDigests.length > 0) {
    const digestKeysToDelete = scopedDigests.map((item) => item.key);
    await replaceRecords('digests', [], digestKeysToDelete);
    for (const key of digestKeysToDelete) deletedDigestKeys.add(key);
    freed = true;
    if (!evictAllRemaining) {
      if (articlesModified) notifyOfflineArticlesChanged();
      return {
        freed,
        deletedArticleKeys,
        strippedArticleKeys,
        deletedDigestKeys,
      };
    }
  }

  // Tier 4: HTML content bodies from oldest non-saved unread articles
  const unreadWithBodies = articles
    .filter(
      (article) =>
        !deletedArticleKeys.has(article.key) &&
        !strippedArticleKeys.has(article.key) &&
        isEvictableArticle(article) &&
        !article.read &&
        estimateArticleBodyBytes(article) > 0,
    )
    .sort(sortOldestEvictionCandidate);
  if (unreadWithBodies.length > 0) {
    const stripped = unreadWithBodies.map((article) => ({
      ...article,
      content: null,
    }));
    try {
      await replaceRecords('articles', stripped, []);
      for (const article of stripped) strippedArticleKeys.add(article.key);
      freed = true;
      articlesModified = true;
    } catch {
      // Nothing further to strip if storage rejects even smaller writes.
    }
  }

  if (articlesModified) {
    notifyOfflineArticlesChanged();
  }
  return {
    freed,
    deletedArticleKeys,
    strippedArticleKeys,
    deletedDigestKeys,
  };
}

export async function evictCachedDataForQuota(
  userScope: string,
  pass = 1,
  options: QuotaEvictionOptions & { expectedGeneration?: number } = {},
): Promise<boolean> {
  const generation = options.expectedGeneration ?? clearGeneration;
  if (generation !== clearGeneration || inFlightClears > 0) {
    return false;
  }
  const scope = await resolveWritableScopeInternal(userScope, generation);
  if (!scope || generation !== clearGeneration) return false;
  const result = await evictCachedDataForQuotaInternal(scope, pass, options);
  return result.freed;
}

async function commitArticleChanges(
  existing: CachedArticle[],
  kept: CachedArticle[],
  ...writeOptions: [CacheWriteOptions?]
): Promise<void> {
  const existingByKey = new Map(
    existing.map((article) => [article.key, article]),
  );
  const keptKeys = new Set(kept.map((article) => article.key));
  const deleteKeySet = new Set(
    existing
      .filter((article) => !keptKeys.has(article.key))
      .map((article) => article.key),
  );
  let changedRecords = kept.filter((article) => {
    const previous = existingByKey.get(article.key);
    return !previous || hasCachedArticleChanged(previous, article);
  });
  const scope = kept[0]?.scope ?? existing[0]?.scope;

  await withQuotaRecovery(
    () =>
      replaceRecords(
        'articles',
        changedRecords,
        [...deleteKeySet],
        ...writeOptions,
      ),
    async (pass) => {
      if (!scope) return false;
      const eviction = await evictCachedDataForQuotaInternal(scope, pass);
      let batchPruned = false;

      if (
        eviction.deletedArticleKeys.size > 0 ||
        eviction.strippedArticleKeys.size > 0
      ) {
        const nextChanged: CachedArticle[] = [];
        for (const article of changedRecords) {
          if (eviction.deletedArticleKeys.has(article.key)) {
            if (existingByKey.has(article.key)) {
              deleteKeySet.add(article.key);
            }
            batchPruned = true;
            continue;
          }
          if (
            eviction.strippedArticleKeys.has(article.key) &&
            estimateArticleBodyBytes(article) > 0
          ) {
            nextChanged.push({ ...article, content: null });
            batchPruned = true;
            continue;
          }
          nextChanged.push(article);
        }
        changedRecords = nextChanged;
      }

      if (!eviction.freed && !batchPruned && changedRecords.length > 0) {
        const protectedKeys = await getProtectedEvictionKeys(
          scope,
          changedRecords,
        );
        const isEvictable = (article: CachedArticle): boolean =>
          article.saved !== true && !protectedKeys.has(article.key);
        const dropOrStripBatch = (evictAll: boolean): boolean => {
          let modified = false;
          const historyRecoveryKeys = new Set(
            changedRecords
              .filter(
                (article) =>
                  isEvictable(article) &&
                  isHistoryOrRecoveryEvictionCandidate(article),
              )
              .map((article) => article.key),
          );
          if (historyRecoveryKeys.size > 0) {
            changedRecords = changedRecords.filter((article) => {
              if (!historyRecoveryKeys.has(article.key)) return true;
              if (existingByKey.has(article.key)) deleteKeySet.add(article.key);
              return false;
            });
            modified = true;
            if (!evictAll) return true;
          }
          const readStripKeys = new Set(
            changedRecords
              .filter(
                (article) =>
                  isEvictable(article) &&
                  Boolean(article.read) &&
                  estimateArticleBodyBytes(article) > 0,
              )
              .map((article) => article.key),
          );
          if (readStripKeys.size > 0) {
            changedRecords = changedRecords.map((article) =>
              readStripKeys.has(article.key)
                ? { ...article, content: null }
                : article,
            );
            modified = true;
            if (!evictAll) return true;
          }
          const unreadStripKeys = new Set(
            changedRecords
              .filter(
                (article) =>
                  isEvictable(article) &&
                  !article.read &&
                  estimateArticleBodyBytes(article) > 0,
              )
              .map((article) => article.key),
          );
          if (unreadStripKeys.size > 0) {
            changedRecords = changedRecords.map((article) =>
              unreadStripKeys.has(article.key)
                ? { ...article, content: null }
                : article,
            );
            modified = true;
          }
          return modified;
        };
        batchPruned = dropOrStripBatch(pass >= MAX_QUOTA_EVICTION_PASSES);
      }

      return eviction.freed || batchPruned;
    },
  );
  if (changedRecords.length > 0 || deleteKeySet.size > 0) {
    notifyOfflineArticlesChanged();
  }
}

export interface ServerMutationWatermarkMetadata {
  previousServerRevision?: number | null;
  serverRevision?: number | null;
  stateLineageId?: string | null;
  previousStateHistoryAnchor?: string | null;
  stateHistoryAnchor?: string | null;
  stateAnchorPresent?: boolean | null;
}

function normalizeMetaRevision(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function normalizeMetaString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

export function getCachedServerStateAnchor(
  userScope: string,
): string | null | undefined {
  try {
    return cachedStateAnchorByScope.get(normalizeOfflineScope(userScope));
  } catch {
    return undefined;
  }
}

export async function getServerStateAnchor(
  userScope: string,
): Promise<string | null> {
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const activeScope = await getMetaValue(ACTIVE_SCOPE_KEY);
    if (activeScope !== undefined && activeScope !== scope) return null;
    const anchor = normalizeMetaString(
      await getMetaValue(`server-state-anchor:${scope}`),
    );
    cachedStateAnchorByScope.set(scope, anchor);
    return anchor;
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
  expectedGenerationOrMeta:
    number | ServerMutationWatermarkMetadata = clearGeneration,
  maybeMeta?: ServerMutationWatermarkMetadata,
): Promise<boolean> {
  const expectedGeneration =
    typeof expectedGenerationOrMeta === 'number'
      ? expectedGenerationOrMeta
      : clearGeneration;
  const meta =
    typeof expectedGenerationOrMeta === 'object' &&
    expectedGenerationOrMeta !== null
      ? expectedGenerationOrMeta
      : maybeMeta;
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return false;
  }
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    if (
      expectedGeneration !== clearGeneration ||
      inFlightClears > 0 ||
      (inFlightActivations > 0 &&
        latestRequestedScope !== null &&
        latestRequestedScope !== scope)
    ) {
      return false;
    }
    const watermarkKey = `server-state-at:${scope}`;
    const lineageKey = `server-state-lineage:${scope}`;
    const revisionKey = `server-state-revision:${scope}`;
    const anchorKey = `server-state-anchor:${scope}`;
    const save404Key = `save-404-rollback:${scope}`;
    const restoredAtKey = `rollback-restored-at:${scope}`;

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

    const prevRevision = normalizeMetaRevision(meta?.previousServerRevision);
    const nextRevision = normalizeMetaRevision(meta?.serverRevision);
    const observedPreRevision = prevRevision ?? nextRevision;
    const incomingLineage = normalizeMetaString(meta?.stateLineageId);
    const hasPrevAnchorField =
      meta !== undefined && 'previousStateHistoryAnchor' in meta;
    const hasNextAnchorField =
      meta !== undefined && 'stateHistoryAnchor' in meta;
    const prevAnchor = normalizeMetaString(meta?.previousStateHistoryAnchor);
    const nextAnchor = normalizeMetaString(meta?.stateHistoryAnchor);
    const anchorPresent =
      typeof meta?.stateAnchorPresent === 'boolean'
        ? meta.stateAnchorPresent
        : null;
    const observedPreWrite = normalizedPrev ?? normalizedNext;

    const outcome = await updateMetaValues(
      [
        ACTIVE_SCOPE_KEY,
        watermarkKey,
        lineageKey,
        revisionKey,
        anchorKey,
        restoredAtKey,
      ],
      (values) => {
        if (
          expectedGeneration !== clearGeneration ||
          inFlightClears > 0 ||
          (inFlightActivations > 0 &&
            latestRequestedScope !== null &&
            latestRequestedScope !== scope)
        ) {
          return {
            result: {
              rollbackDetected: false,
              shouldUpdateAnchor: false,
              nextCachedAnchor: null as string | null,
            },
          };
        }
        const currentActiveScope = values.get(ACTIVE_SCOPE_KEY);
        if (currentActiveScope !== undefined && currentActiveScope !== scope) {
          return {
            result: {
              rollbackDetected: false,
              shouldUpdateAnchor: false,
              nextCachedAnchor: null as string | null,
            },
          };
        }
        if (currentActiveScope === undefined && failedSignOutFence) {
          return {
            result: {
              rollbackDetected: false,
              shouldUpdateAnchor: false,
              nextCachedAnchor: null as string | null,
            },
          };
        }

        const writes: Array<readonly [string, OfflineMetaValue]> = [];
        if (currentActiveScope === undefined) {
          writes.push([ACTIVE_SCOPE_KEY, scope]);
          writes.push(['cache-version', OFFLINE_CACHE_VERSION]);
        }

        const prevValue = values.get(watermarkKey);
        const storedWatermark =
          typeof prevValue === 'number' && Number.isFinite(prevValue)
            ? prevValue
            : null;
        const storedLineage = normalizeMetaString(values.get(lineageKey));
        const storedRevision = normalizeMetaRevision(values.get(revisionKey));
        const storedAnchor = normalizeMetaString(values.get(anchorKey));

        const watermarkRegressed =
          observedPreWrite !== null &&
          storedWatermark !== null &&
          observedPreWrite < storedWatermark;
        const lineageChanged =
          storedLineage !== null &&
          incomingLineage !== null &&
          storedLineage !== incomingLineage &&
          (storedWatermark !== null ||
            storedRevision !== null ||
            storedAnchor !== null);
        const sameLineageRevisionRegressed =
          observedPreRevision !== null &&
          storedRevision !== null &&
          observedPreRevision < storedRevision &&
          (!storedLineage ||
            !incomingLineage ||
            storedLineage === incomingLineage);
        const missingHistoryAnchor =
          anchorPresent === false ||
          (storedAnchor !== null &&
            ((hasPrevAnchorField && prevAnchor === null) ||
              (!hasPrevAnchorField &&
                hasNextAnchorField &&
                nextAnchor === null)));

        const rollbackDetected =
          watermarkRegressed ||
          lineageChanged ||
          sameLineageRevisionRegressed ||
          missingHistoryAnchor;
        if (rollbackDetected) {
          writes.push([save404Key, 1]);
          if (watermarkRegressed && observedPreWrite !== null) {
            const existingRestored = values.get(restoredAtKey);
            const nextRestored =
              typeof existingRestored === 'number' &&
              Number.isFinite(existingRestored) &&
              existingRestored >= 0
                ? Math.min(existingRestored, observedPreWrite)
                : observedPreWrite;
            writes.push([restoredAtKey, nextRestored]);
          }
        }

        if (
          normalizedNext !== null &&
          (rollbackDetected ||
            storedWatermark === null ||
            normalizedNext > storedWatermark)
        ) {
          writes.push([watermarkKey, normalizedNext]);
        }
        if (incomingLineage !== null) {
          writes.push([lineageKey, incomingLineage]);
        }
        if (
          nextRevision !== null &&
          (rollbackDetected ||
            storedRevision === null ||
            nextRevision > storedRevision)
        ) {
          writes.push([revisionKey, nextRevision]);
        }

        let nextCachedAnchor: string | null = storedAnchor;
        const canAdvanceAnchor =
          rollbackDetected ||
          storedAnchor === null ||
          anchorPresent === true ||
          prevAnchor === storedAnchor ||
          nextAnchor === storedAnchor;
        if (canAdvanceAnchor) {
          if (nextAnchor !== null) {
            writes.push([anchorKey, nextAnchor]);
            nextCachedAnchor = nextAnchor;
          } else if (
            rollbackDetected &&
            hasNextAnchorField &&
            storedAnchor !== null
          ) {
            writes.push([anchorKey, '']);
            nextCachedAnchor = null;
          }
        }

        return {
          writes,
          result: {
            rollbackDetected,
            shouldUpdateAnchor: true,
            nextCachedAnchor,
          },
        };
      },
    );

    if (outcome.shouldUpdateAnchor && expectedGeneration === clearGeneration) {
      cachedStateAnchorByScope.set(scope, outcome.nextCachedAnchor);
    }
    return outcome.rollbackDetected;
  });
}

interface WatermarkEvaluation {
  isRollback: boolean;
  restoredWatermark: number | null;
  previousWatermark: number | null;
  incomingWatermark: number | null;
}

interface EvaluateWatermarkMetadata {
  serverRevision?: number | null;
  stateLineageId?: string | null;
  stateHistoryAnchor?: string | null;
  stateAnchorPresent?: boolean | null;
  hasIncomingAnchorField?: boolean;
}

export async function evaluateServerWatermark(
  scope: string,
  serverStateAt: number | null | undefined,
  expectedGeneration: number,
  meta?: EvaluateWatermarkMetadata,
): Promise<WatermarkEvaluation> {
  const watermarkKey = `server-state-at:${scope}`;
  const lineageKey = `server-state-lineage:${scope}`;
  const revisionKey = `server-state-revision:${scope}`;
  const anchorKey = `server-state-anchor:${scope}`;
  const save404Key = `save-404-rollback:${scope}`;
  const restoredAtKey = `rollback-restored-at:${scope}`;

  const hasIncoming =
    typeof serverStateAt === 'number' &&
    Number.isFinite(serverStateAt) &&
    serverStateAt >= 0;
  const normalizedIncoming = hasIncoming ? Math.floor(serverStateAt) : null;
  const incomingRevision = normalizeMetaRevision(meta?.serverRevision);
  const incomingLineage = normalizeMetaString(meta?.stateLineageId);
  const incomingAnchor = normalizeMetaString(meta?.stateHistoryAnchor);
  const anchorPresent =
    typeof meta?.stateAnchorPresent === 'boolean'
      ? meta.stateAnchorPresent
      : null;

  const outcome = await updateMetaValues(
    [
      watermarkKey,
      lineageKey,
      revisionKey,
      anchorKey,
      save404Key,
      restoredAtKey,
    ],
    (values) => {
      const prevValue = values.get(watermarkKey);
      const prevWatermark =
        typeof prevValue === 'number' && Number.isFinite(prevValue)
          ? prevValue
          : null;
      const storedLineage = normalizeMetaString(values.get(lineageKey));
      const storedRevision = normalizeMetaRevision(values.get(revisionKey));
      const storedAnchor = normalizeMetaString(values.get(anchorKey));
      const save404Rollback = values.get(save404Key) === 1;
      const rawLatchedRestored = values.get(restoredAtKey);
      const latchedRestoredAt =
        typeof rawLatchedRestored === 'number' &&
        Number.isFinite(rawLatchedRestored) &&
        rawLatchedRestored >= 0
          ? Math.floor(rawLatchedRestored)
          : null;

      const regressed =
        normalizedIncoming !== null &&
        prevWatermark !== null &&
        normalizedIncoming < prevWatermark;
      const lineageChanged =
        storedLineage !== null &&
        incomingLineage !== null &&
        storedLineage !== incomingLineage &&
        (prevWatermark !== null ||
          storedRevision !== null ||
          storedAnchor !== null);
      const sameLineageRevisionRegressed =
        incomingRevision !== null &&
        storedRevision !== null &&
        incomingRevision < storedRevision &&
        (!storedLineage ||
          !incomingLineage ||
          storedLineage === incomingLineage);
      const missingHistoryAnchor =
        anchorPresent === false ||
        (storedAnchor !== null &&
          Boolean(meta?.hasIncomingAnchorField) &&
          incomingAnchor === null);
      const isRollback =
        regressed ||
        lineageChanged ||
        sameLineageRevisionRegressed ||
        missingHistoryAnchor ||
        save404Rollback ||
        latchedRestoredAt !== null;

      const candidateIncomingRestored =
        regressed && normalizedIncoming !== null ? normalizedIncoming : null;
      const restoredWatermark =
        latchedRestoredAt !== null
          ? candidateIncomingRestored !== null
            ? Math.min(latchedRestoredAt, candidateIncomingRestored)
            : latchedRestoredAt
          : candidateIncomingRestored;

      if (expectedGeneration !== clearGeneration) {
        return {
          result: {
            evaluation: {
              isRollback: false,
              restoredWatermark: null,
              previousWatermark: prevWatermark,
              incomingWatermark: normalizedIncoming,
            } satisfies WatermarkEvaluation,
            shouldUpdateAnchor: false,
            nextCachedAnchor: storedAnchor,
          },
        };
      }

      const writes: Array<readonly [string, OfflineMetaValue]> = [];
      if (save404Rollback) {
        writes.push([save404Key, 0]);
      }
      if (latchedRestoredAt !== null) {
        writes.push([restoredAtKey, -1]);
      }
      if (normalizedIncoming !== null) {
        writes.push([watermarkKey, normalizedIncoming]);
      }
      if (incomingLineage !== null) {
        writes.push([lineageKey, incomingLineage]);
      }
      if (incomingRevision !== null) {
        writes.push([revisionKey, incomingRevision]);
      }

      let nextCachedAnchor: string | null = storedAnchor;
      if (incomingAnchor !== null) {
        writes.push([anchorKey, incomingAnchor]);
        nextCachedAnchor = incomingAnchor;
      } else if (meta?.hasIncomingAnchorField) {
        if (storedAnchor !== null) {
          writes.push([anchorKey, '']);
        }
        nextCachedAnchor = null;
      }

      return {
        writes,
        result: {
          evaluation: {
            isRollback,
            restoredWatermark: isRollback ? restoredWatermark : null,
            previousWatermark: prevWatermark,
            incomingWatermark: normalizedIncoming,
          } satisfies WatermarkEvaluation,
          shouldUpdateAnchor: true,
          nextCachedAnchor,
        },
      };
    },
  );

  if (outcome.shouldUpdateAnchor && expectedGeneration === clearGeneration) {
    cachedStateAnchorByScope.set(scope, outcome.nextCachedAnchor);
  }
  return outcome.evaluation;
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
      (mutation.state === 'pending' || mutation.state === 'blocked') &&
      mutation.blockedStatus === 404 &&
      incomingIds.has(mutation.articleId)
    ) {
      const updated: OfflineMutation = {
        ...mutation,
        state: 'pending',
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

function filterSupersededOutboxMutations(
  scope: string,
  mutations: OfflineMutation[],
  supersededBy: CacheArticlesOptions['supersededBy'],
): OfflineMutation[] {
  if (!supersededBy || supersededBy.length === 0) {
    return mutations;
  }
  const targetsByArticle = new Map<
    string,
    Array<{
      type: OfflineMutationType;
      dedupeKey: string;
      preservesOpenOnVisibility: boolean;
    }>
  >();
  for (const target of supersededBy) {
    const normalizedArticleId = target.articleId.trim();
    if (!normalizedArticleId) continue;
    const normalizedTarget = {
      type: target.type,
      dedupeKey: mutationDedupeKey(normalizedArticleId, target.type),
      preservesOpenOnVisibility:
        target.type === 'hide' ||
        target.type === 'unhide' ||
        target.type === 'restore',
    };
    const articleTargets = targetsByArticle.get(normalizedArticleId);
    if (articleTargets) {
      articleTargets.push(normalizedTarget);
    } else {
      targetsByArticle.set(normalizedArticleId, [normalizedTarget]);
    }
  }
  if (targetsByArticle.size === 0) {
    return mutations;
  }

  const filtered: OfflineMutation[] = [];
  for (const mutation of mutations) {
    if (mutation.scope !== scope) {
      filtered.push(mutation);
      continue;
    }
    const articleTargets = targetsByArticle.get(mutation.articleId);
    if (!articleTargets) {
      filtered.push(mutation);
      continue;
    }

    let current = mutation;
    let wasRemoved = false;

    for (const target of articleTargets) {
      if (target.preservesOpenOnVisibility && current.type === 'open') {
        if (current.hideOnOpen !== false) {
          current = {
            ...current,
            hideOnOpen: false,
          };
        }
        continue;
      }
      if (
        current.dedupeKey === target.dedupeKey ||
        supersedesMutationType(target.type, current.type)
      ) {
        wasRemoved = true;
        break;
      }
    }

    if (!wasRemoved) {
      filtered.push(current);
    }
  }
  return filtered;
}

export async function cacheArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
  options: CacheArticlesOptions = {},
): Promise<void> {
  const generation = clearGeneration;
  let shouldReplay = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const { hideOnOpen: defaultHideOnOpen } =
      await getOfflineGlobalSettingsInternal(scope);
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
    const effectivePending = filterSupersededOutboxMutations(
      scope,
      pending,
      options.supersededBy,
    );
    const activeByArticleId = buildActiveMutationsByArticleId(
      scope,
      effectivePending,
    );
    const pendingSaveKeys = getPendingSaveKeys(scope, effectivePending);
    const failedSaveIds = getFailedSaveArticleIds(scope, effectivePending);
    const onlineSaveKeys = getProtectedOnlineSaveKeys(scope);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
      failedSaveIds,
      onlineSaveKeys,
      defaultHideOnOpen,
    );
    const merged = new Map(existing.map((article) => [article.key, article]));
    for (const article of articles) {
      if (article.id) {
        const key = scopedKey(scope, article.id);
        const previous = merged.get(key);
        const incomingRecord = article as OfflineArticle & {
          syncedServerStateAt?: number | null;
        };
        const mergedBase = applyProtectedOnlineSave(
          mergeArticleWithPrevious(article, previous, {
            local_only: article.local_only ?? false,
            ...(incomingRecord.syncedServerStateAt !== undefined
              ? { syncedServerStateAt: incomingRecord.syncedServerStateAt }
              : {}),
          }),
          key,
          onlineSaveKeys,
          previous,
        );
        const hasPendingBoost = hasActiveBoostMutation(
          article.id,
          activeByArticleId,
        );
        const withLocalIntent = applyPendingIntentFromIndex(
          mergedBase,
          activeByArticleId,
          defaultHideOnOpen,
        );
        merged.set(
          key,
          makeCachedArticle(
            scope,
            {
              ...withLocalIntent,
              preBoostState: hasPendingBoost
                ? (previous?.preBoostState ?? capturePreBoostState(mergedBase))
                : null,
            },
            previous,
            timestamp,
          ),
        );
      }
    }
    const kept = trimArticles(
      [...merged.values()],
      normalizeLimits(limits),
      protectedSavedKeys,
      getPendingArticleKeys(scope, effectivePending),
      getPendingVisibleArticleKeys(scope, effectivePending),
      new Set(
        [...onlineSaveKeys].filter(
          (key) => !pendingSaveKeys.has(key) && !merged.get(key)?.local_only,
        ),
      ),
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
  const hasAuthoritativeSavedIds = Array.isArray(options.savedArticleIds);
  const isPartial =
    options.partial === true ||
    (typeof options.page === 'number' && options.page > 1) ||
    (!hasAuthoritativeSavedIds &&
      (options.hasMore === true ||
        (typeof options.totalPages === 'number' && options.totalPages > 1) ||
        (typeof options.totalArticles === 'number' &&
          options.totalArticles > articles.length)));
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
    const { hideOnOpen: defaultHideOnOpen } =
      await getOfflineGlobalSettingsInternal(scope);

    const normalizedLimits = normalizeLimits(options);
    const watermarkEval = await evaluateServerWatermark(
      scope,
      serverStateAt,
      generation,
      {
        serverRevision: options.snapshotRevision,
        stateLineageId: options.stateLineageId,
        stateHistoryAnchor: options.stateHistoryAnchor,
        stateAnchorPresent: options.stateAnchorPresent,
        hasIncomingAnchorField: 'stateHistoryAnchor' in options,
      },
    );
    if (generation !== clearGeneration) return;

    if (
      typeof options.snapshotAt === 'number' &&
      Number.isFinite(options.snapshotAt) &&
      options.snapshotAt > 0
    ) {
      const savedSnapshotKey = `last-saved-snapshot-at:${scope}`;
      const incomingSnapshotAt = options.snapshotAt;
      const acceptedSavedSnapshot = await updateMetaValues(
        [savedSnapshotKey],
        (values) => {
          if (generation !== clearGeneration) {
            return { result: false };
          }
          const prevSavedAt = values.get(savedSnapshotKey);
          if (
            !watermarkEval.isRollback &&
            typeof prevSavedAt === 'number' &&
            Number.isFinite(prevSavedAt) &&
            incomingSnapshotAt < prevSavedAt
          ) {
            return { result: false };
          }
          return {
            writes: [[savedSnapshotKey, Math.floor(incomingSnapshotAt)]],
            result: true,
          };
        },
      );
      if (!acceptedSavedSnapshot || generation !== clearGeneration) return;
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
    const incomingPageIds = new Set(articles.map((article) => article.id));
    const authoritativeSavedIds = hasAuthoritativeSavedIds
      ? new Set([
          ...(options.savedArticleIds ?? []).filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          ),
          ...incomingPageIds,
        ])
      : incomingPageIds;
    const requeued = watermarkEval.isRollback
      ? await requeueRollbackSaves(
          scope,
          existing,
          pending,
          initialActiveByArticleId,
          pendingSaveKeys,
          failedSaveIds,
          authoritativeSavedIds,
          normalizedLimits.savedArticles,
          watermarkEval.restoredWatermark,
          watermarkEval.previousWatermark,
          generation,
        )
      : false;
    const woken = await wakeRegeneratedSaves(
      scope,
      pending,
      authoritativeSavedIds,
      generation,
    );
    shouldReplay = requeued || woken;

    const activeByArticleId =
      requeued || woken
        ? buildActiveMutationsByArticleId(scope, pending)
        : initialActiveByArticleId;
    const newerOnlineSaveKeys = watermarkEval.isRollback
      ? new Set<string>()
      : getNewerSettledOnlineSaveKeys(scope, {
          snapshotRevision: options.snapshotRevision,
          snapshotAt: options.snapshotAt,
        });
    const onlineSaveKeys = getProtectedOnlineSaveKeys(scope, {
      snapshotRevision: options.snapshotRevision,
      snapshotAt: options.snapshotAt,
      incomingIds: incomingPageIds,
      ...(hasAuthoritativeSavedIds
        ? { serverSavedIds: authoritativeSavedIds }
        : {}),
    });
    const currentPendingSaveKeys = getPendingSaveKeys(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      currentPendingSaveKeys,
      getFailedSaveArticleIds(scope, pending),
      onlineSaveKeys,
      defaultHideOnOpen,
    );

    const retained = existing
      .map((article) => {
        const resolved = applyPendingIntentFromIndex(
          article,
          activeByArticleId,
          defaultHideOnOpen,
        );
        const isServerSaved = authoritativeSavedIds.has(article.id);
        const isUnconfirmedSave =
          resolved.saved === true &&
          !isServerSaved &&
          (article.local_only === true ||
            currentPendingSaveKeys.has(article.key));
        const syncedStamp = isServerSaved
          ? resolveSavedWatermarkStamp(
              true,
              false,
              article,
              watermarkEval.incomingWatermark,
            )
          : undefined;
        return makeCachedArticle(
          scope,
          {
            ...resolved,
            ...(isServerSaved ? { local_only: false } : {}),
            ...(isUnconfirmedSave ? { local_only: true } : {}),
            ...(syncedStamp !== undefined
              ? { syncedServerStateAt: syncedStamp }
              : {}),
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
          authoritativeSavedIds.has(article.id) ||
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
      const preserveNewerSavedAt =
        newerOnlineSaveKeys.has(key) &&
        typeof previous?.saved_at === 'number' &&
        Number.isFinite(previous.saved_at) &&
        (typeof article.saved_at !== 'number' ||
          !Number.isFinite(article.saved_at) ||
          previous.saved_at > article.saved_at);
      const withLocalIntent = applyPendingIntentFromIndex(
        mergeArticleWithPrevious(article, previous, {
          local_only: false,
          saved: true,
          ...(preserveNewerSavedAt ? { saved_at: previous.saved_at } : {}),
          ...(syncedStamp !== undefined
            ? { syncedServerStateAt: syncedStamp }
            : {}),
        }),
        activeByArticleId,
        defaultHideOnOpen,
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
      new Set(
        [...onlineSaveKeys].filter(
          (key) =>
            !currentPendingSaveKeys.has(key) && !merged.get(key)?.local_only,
        ),
      ),
    );
    if (generation !== clearGeneration) return;
    await commitArticleChanges(existing, kept);
  });
  if (shouldReplay && generation === clearGeneration) dispatchOutboxReplay();
}

async function getScopedArticlesWithPendingIntent(
  scope: string,
): Promise<CachedArticle[]> {
  const [articles, outbox, { hideOnOpen }] = await Promise.all([
    getScopedArticles(scope),
    getAllRecords<OfflineMutation>('outbox'),
    getOfflineGlobalSettingsInternal(scope),
  ]);
  const activeByArticleId = buildActiveMutationsByArticleId(scope, outbox);
  if (activeByArticleId.size === 0) {
    return articles;
  }
  return articles.map((article) => {
    const articleMutations = activeByArticleId.get(article.id);
    if (!articleMutations || articleMutations.length === 0) {
      return article;
    }
    const mirroredSequence =
      typeof article.mirroredOutboxSequence === 'number' &&
      Number.isFinite(article.mirroredOutboxSequence)
        ? article.mirroredOutboxSequence
        : 0;
    if (mirroredSequence <= 0) {
      return applyPendingIntentFromIndex(
        article,
        activeByArticleId,
        hideOnOpen,
      );
    }
    const unmirrored = articleMutations.filter(
      (mutation) => mutation.sequence > mirroredSequence,
    );
    if (unmirrored.length === 0) {
      return article;
    }
    return applyPendingIntentFromIndex(
      article,
      new Map([[article.id, unmirrored]]),
      hideOnOpen,
    );
  });
}

export async function getCachedArticles(
  userScope: string,
  options: GetCachedArticlesOptions = {},
): Promise<CachedArticle[]> {
  const scope = normalizeOfflineScope(userScope);
  const categoryKey = normalizeCategoryKey(options.category);
  const savedOnly = Boolean(options.savedOnly);
  const feedOnly = Boolean(options.feedId);
  const preserveReadIdSet =
    options.preserveReadIds && options.preserveReadIds.length > 0
      ? new Set(
          options.preserveReadIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          ),
        )
      : null;
  const sort = options.sort ?? (savedOnly ? 'newest' : 'ranked');
  const cached = await getScopedArticlesWithPendingIntent(scope);
  const articles = cached.filter((article) => {
    if (savedOnly && article.saved !== true) return false;
    if (!savedOnly && article.cleared_at != null && !article.saved) {
      return false;
    }
    if (
      options.visibleOnly &&
      !savedOnly &&
      !matchesOfflineVisibility(article, options)
    ) {
      return false;
    }
    if (
      options.unreadOnly &&
      article.read === true &&
      !preserveReadIdSet?.has(article.id)
    ) {
      return false;
    }
    if (options.inProgressOnly && !isArticleInProgress(article)) return false;
    if (options.feedId && article.feed_id !== options.feedId) return false;
    if (categoryKey) {
      const articleCategoryKey =
        normalizeCategoryKey(article.feed_category) ||
        (article.feed_id
          ? normalizeCategoryKey(options.feedCategoryById?.[article.feed_id])
          : '');
      if (articleCategoryKey !== categoryKey) return false;
    }
    return true;
  });
  const globalStream =
    options.visibleOnly && !savedOnly && !options.showHidden && !feedOnly;
  const copies = globalStream ? secondaryStoryCopies(articles, sort) : null;
  const visible = copies?.size
    ? articles.filter((article) => !copies.has(article))
    : articles;
  const cachedIds =
    globalStream && sort === 'ranked'
      ? new Set(cached.map((article) => article.id))
      : undefined;
  visible.sort((a, b) =>
    compareCachedArticlesBySort(a, b, sort, options, cachedIds),
  );
  return options.limit === undefined
    ? visible
    : visible.slice(0, Math.max(0, options.limit));
}

export async function getCachedArticleById(
  userScope: string,
  articleId: string,
): Promise<CachedArticle | null> {
  const normalizedId = articleId.trim();
  if (!normalizedId) return null;
  const scope = normalizeOfflineScope(userScope);
  const articles = await getScopedArticlesWithPendingIntent(scope);
  return articles.find((article) => article.id === normalizedId) ?? null;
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
    preserveReadIds?: readonly string[];
    inProgressOnly?: boolean;
    visibleOnly?: boolean;
    visibility?: OfflineVisibilityFilter | OfflineVisibilityOptions;
    includeRetainedSaved?: boolean;
    isFullSavedSnapshot?: boolean;
    savedArticleIds?: readonly string[];
    snapshotAt?: number | null;
    snapshotRevision?: number;
  } = {},
): Promise<T[]> {
  const scope = normalizeOfflineScope(userScope);
  const preserveReadIdSet =
    options.preserveReadIds && options.preserveReadIds.length > 0
      ? new Set(
          options.preserveReadIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          ),
        )
      : null;
  const visibilityFilter: typeof options.visibility =
    options.visibility ?? (options.visibleOnly ? 'visible' : undefined);
  const { hideOnOpen: defaultHideOnOpen } =
    await getOfflineGlobalSettingsInternal(scope);
  const cachedArticles = await getScopedArticles(scope);
  const pending = (await getAllRecords<OfflineMutation>('outbox')).filter(
    (mutation) => mutation.scope === scope,
  );
  const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
  const cachedById = new Map(cachedArticles.map((item) => [item.id, item]));
  const pendingSaveIds = getPendingSaveArticleIds(scope, pending);
  const failedSaveIds = getFailedSaveArticleIds(scope, pending);
  const pendingReadingCheckpointIds = getPendingReadingCheckpointArticleIds(
    scope,
    pending,
  );
  const serverIds = new Set(
    articles.filter((item) => !item.local_only).map((item) => item.id),
  );
  const incomingSavedIds = new Set(
    articles
      .filter((item) => !item.local_only && Boolean(item.saved))
      .map((item) => item.id),
  );
  const authoritativeSavedIds = Array.isArray(options.savedArticleIds)
    ? new Set(
        options.savedArticleIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ),
      )
    : null;
  const knownServerSavedIds = authoritativeSavedIds
    ? new Set([...serverIds, ...authoritativeSavedIds])
    : serverIds;
  const onlineSaveKeys = getProtectedOnlineSaveKeys(scope, {
    snapshotRevision: options.snapshotRevision,
    snapshotAt: options.snapshotAt ?? undefined,
    incomingIds: authoritativeSavedIds
      ? new Set([...incomingSavedIds, ...authoritativeSavedIds])
      : incomingSavedIds,
  });

  const reconciled: T[] = [];
  const seenIds = new Set<string>();

  for (const article of articles) {
    if (!article.id || seenIds.has(article.id)) continue;
    if (article.local_only && options.includeRetainedSaved) {
      continue;
    }
    const key = scopedKey(scope, article.id);
    const cached = cachedById.get(article.id);
    const preserveRollbackLocalOnly =
      Boolean(cached?.local_only) &&
      typeof options.snapshotAt === 'number' &&
      options.snapshotAt > 0 &&
      (cached?.updatedAt ?? 0) > options.snapshotAt;
    const mergedBase = applyProtectedOnlineSave(
      normalizeArticleFlags(
        mergeArticleWithPrevious(article, cached, {
          local_only: Boolean(article.local_only) || preserveRollbackLocalOnly,
        }),
      ),
      key,
      onlineSaveKeys,
      cached,
    );
    const resolved = applyPendingIntentFromIndex(
      mergedBase,
      activeByArticleId,
      defaultHideOnOpen,
    ) as unknown as T;
    if (options.savedOnly && !resolved.saved) continue;
    if (
      options.unreadOnly &&
      Boolean(resolved.read) &&
      !preserveReadIdSet?.has(resolved.id)
    ) {
      continue;
    }
    if (options.inProgressOnly && !isArticleInProgress(resolved)) continue;
    if (
      visibilityFilter &&
      !matchesOfflineVisibility(resolved, visibilityFilter)
    ) {
      continue;
    }
    seenIds.add(resolved.id);
    reconciled.push(resolved);
  }

  if (options.includeRetainedSaved) {
    const retained = cachedArticles
      .sort(sortSavedArticles)
      .map((item) => {
        const isOnlineSaved = onlineSaveKeys.has(item.key);
        return {
          original: item,
          isOnlineSaved,
          resolved: applyPendingIntentFromIndex(
            isOnlineSaved ? { ...item, saved: true } : item,
            activeByArticleId,
            defaultHideOnOpen,
          ),
        };
      })
      .filter(
        ({ original, isOnlineSaved, resolved }) =>
          resolved.saved === true &&
          (!options.unreadOnly ||
            !resolved.read ||
            Boolean(preserveReadIdSet?.has(resolved.id))) &&
          (!options.inProgressOnly || isArticleInProgress(resolved)) &&
          !knownServerSavedIds.has(resolved.id) &&
          !seenIds.has(resolved.id) &&
          !(
            failedSaveIds.has(resolved.id) &&
            !pendingSaveIds.has(resolved.id) &&
            !isOnlineSaved
          ) &&
          (options.isFullSavedSnapshot || authoritativeSavedIds !== null
            ? true
            : Boolean(original.local_only) ||
              pendingSaveIds.has(resolved.id) ||
              isOnlineSaved ||
              (Boolean(options.inProgressOnly) &&
                pendingReadingCheckpointIds.has(resolved.id))),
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
export async function cacheHistoryArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  const normalizedLimits = normalizeLimits(limits);
  const boundedIncoming = [...articles]
    .sort((a, b) => {
      const aRead = a.read_at ?? a.updated_at ?? a.fetched_at ?? 0;
      const bRead = b.read_at ?? b.updated_at ?? b.fetched_at ?? 0;
      return bRead - aRead || b.id.localeCompare(a.id);
    })
    .slice(0, normalizedLimits.historyArticles)
    .map((article) => ({
      ...article,
      read: true,
      history_cached: true,
    }));
  return cacheArticles(userScope, boundedIncoming, limits);
}

export async function getCachedHistoryArticles(
  userScope: string,
  limit?: number,
): Promise<CachedArticle[]> {
  const scope = normalizeOfflineScope(userScope);
  const maxItems =
    limit === undefined
      ? DEFAULT_OFFLINE_LIMITS.historyArticles
      : Math.max(0, Math.floor(limit));
  const articles = (await getScopedArticlesWithPendingIntent(scope))
    .filter((article) => matchesOfflineVisibility(article, 'history'))
    .sort(sortHistoryArticles);
  return articles.slice(0, maxItems);
}

export type ClearCachedHistoryOptions = {
  feedId?: string;
  category?: string;
  readAfter?: number;
  readBefore?: number;
};

export async function clearCachedHistoryArticles(
  userScope: string,
  options: ClearCachedHistoryOptions = {},
): Promise<void> {
  const scope = normalizeOfflineScope(userScope);
  const feedId =
    typeof options.feedId === 'string' ? options.feedId.trim() : '';
  const categoryKey = normalizeCategoryKey(options.category);
  const readAfter =
    typeof options.readAfter === 'number' && Number.isFinite(options.readAfter)
      ? Math.floor(options.readAfter)
      : undefined;
  const readBefore =
    typeof options.readBefore === 'number' &&
    Number.isFinite(options.readBefore)
      ? Math.floor(options.readBefore)
      : undefined;

  const generation = clearGeneration;
  await runFencedScopeWrite(scope, generation, async (writableScope) => {
    const existing = await getScopedArticles(writableScope);
    if (generation !== clearGeneration) return;

    const kept: CachedArticle[] = [];
    let changed = false;

    for (const article of existing) {
      if (article.saved || !matchesOfflineVisibility(article, 'history')) {
        kept.push(article);
        continue;
      }

      if (feedId && article.feed_id !== feedId) {
        kept.push(article);
        continue;
      }

      if (
        categoryKey &&
        normalizeCategoryKey(article.feed_category) !== categoryKey
      ) {
        kept.push(article);
        continue;
      }

      const readTs =
        article.read_at ?? article.updated_at ?? article.fetched_at ?? 0;
      if (readAfter !== undefined && readTs < readAfter) {
        kept.push(article);
        continue;
      }
      if (readBefore !== undefined && readTs > readBefore) {
        kept.push(article);
        continue;
      }

      changed = true;
    }

    if (!changed || generation !== clearGeneration) return;
    await commitArticleChanges(existing, kept);
  });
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

function getDigestArticleScore(article: DigestPayloadRecord): number | null {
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
  return null;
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
  return (
    record.aiGenerated === true ||
    record.synthesisStatus === 'ai' ||
    record.source === 'ai'
  );
}

function isHeuristicDigestPayload(payload: OfflineJsonValue): boolean {
  const record = asObjectRecord(payload);
  if (!record || isAiDigestPayload(payload)) return false;
  return (
    record.synthesisStatus === 'heuristic' ||
    (record.aiEnabled === false &&
      record.synthesisStatus !== 'empty' &&
      record.synthesisStatus !== 'fallback')
  );
}

function isAuthoritativeDigestPayload(payload: OfflineJsonValue): boolean {
  return isAiDigestPayload(payload) || isHeuristicDigestPayload(payload);
}

function isAuthoritativeDigestRecord(
  item: Pick<CachedDigest, 'payload'>,
): boolean {
  return isAuthoritativeDigestPayload(item.payload);
}

function isHistoricalDigestRecord(
  item: Pick<CachedDigest, 'payload'>,
): boolean {
  return asObjectRecord(item.payload)?.isHistorical === true;
}

function isFallbackDigestPayload(payload: OfflineJsonValue): boolean {
  const record = asObjectRecord(payload);
  if (!record || isAuthoritativeDigestPayload(payload)) return false;
  return (
    record.synthesisStatus === 'fallback' ||
    record.source === 'fallback' ||
    record.aiEnabled === true
  );
}

function getDigestWindowDays(
  digestOrPayload: Pick<OfflineDigest, 'id' | 'payload'> | OfflineJsonValue,
): number | null {
  const maybeDigest = asObjectRecord(digestOrPayload);
  const payload =
    maybeDigest &&
    'payload' in maybeDigest &&
    typeof maybeDigest.id === 'string'
      ? maybeDigest.payload
      : digestOrPayload;
  const record = asObjectRecord(payload);
  const days = record?.windowDays;
  if (typeof days === 'number' && Number.isFinite(days) && days >= 1) {
    return days;
  }
  if (maybeDigest && typeof maybeDigest.id === 'string') {
    const match = /^briefing-(?:(?:cat|feed)-[^-]+-)?(\d+)(?:-\d+)?$/.exec(
      maybeDigest.id,
    );
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }
  return null;
}

function getDigestSlotKey(
  digestOrPayload: Pick<OfflineDigest, 'id' | 'payload'> | OfflineJsonValue,
): string | null {
  const maybeDigest = asObjectRecord(digestOrPayload);
  const payload =
    maybeDigest &&
    'payload' in maybeDigest &&
    typeof maybeDigest.id === 'string'
      ? maybeDigest.payload
      : digestOrPayload;
  const record = asObjectRecord(payload);
  if (record?.isHistorical === true) {
    const sig =
      typeof record.signature === 'string' ? record.signature.trim() : '';
    if (sig) return `snapshot\u0000${sig}`;
    if (maybeDigest && typeof maybeDigest.id === 'string' && maybeDigest.id) {
      return `snapshot-id\u0000${maybeDigest.id}`;
    }
    return null;
  }
  const days = getDigestWindowDays(digestOrPayload);
  if (days === null) return null;
  const category =
    typeof record?.category === 'string' && record.category.trim()
      ? record.category.trim()
      : '';
  const feedId =
    typeof record?.feedId === 'string' && record.feedId.trim()
      ? record.feedId.trim()
      : '';
  return `${category}\u0000${feedId}\u0000${days}`;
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
    if (Array.isArray(story.relatedArticleIds)) {
      for (const rawId of story.relatedArticleIds) {
        if (typeof rawId === 'string' && rawId) {
          referencedIds.add(rawId);
        }
      }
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
  options: { preserveArticleOrder?: boolean } = {},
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

    const preserveOrder = Boolean(
      options.preserveArticleOrder || rawRecord.isHistorical === true,
    );
    const ranked = preserveOrder
      ? indexed
      : [...indexed].sort((a, b) => {
          const aScore = getDigestArticleScore(a.article);
          const bScore = getDigestArticleScore(b.article);
          if (aScore !== null && bScore !== null) {
            if (bScore !== aScore) return bScore - aScore;
          } else if (aScore !== null) {
            return -1;
          } else if (bScore !== null) {
            return 1;
          }
          return a.index - b.index;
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

    const orderedEntries =
      !preserveOrder && indexed.length > WEEKLY_DIGEST_LIMIT ? ranked : indexed;
    const boundedAll: OfflineJsonValue[] = [];
    const seenIds = new Set<string>();
    for (const entry of orderedEntries) {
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

    if (Array.isArray(rawRecord.activeFeeds)) {
      const retainedFeedCounts = new Map<string, number>();
      const retainedFeedTitles = new Map<string, string>();
      for (const entry of boundedAll) {
        const art = asObjectRecord(entry);
        const feedId =
          typeof art?.feed_id === 'string' && art.feed_id.trim()
            ? art.feed_id
            : null;
        if (!feedId) continue;
        retainedFeedCounts.set(
          feedId,
          (retainedFeedCounts.get(feedId) ?? 0) + 1,
        );
        if (
          !retainedFeedTitles.has(feedId) &&
          typeof art?.feed_title === 'string' &&
          art.feed_title.trim()
        ) {
          retainedFeedTitles.set(feedId, art.feed_title.trim());
        }
      }

      const nextActiveFeeds: DigestPayloadRecord[] = [];
      const seenFeedIds = new Set<string>();
      for (const rawFeed of rawRecord.activeFeeds) {
        const feed = asObjectRecord(rawFeed);
        if (!feed) continue;
        const feedId =
          typeof feed.feedId === 'string' && feed.feedId.trim()
            ? feed.feedId
            : null;
        if (!feedId || seenFeedIds.has(feedId)) continue;
        const count = retainedFeedCounts.get(feedId) ?? 0;
        if (count <= 0) continue;
        seenFeedIds.add(feedId);
        const clonedFeed = cloneOfflineJsonValue(feed) as DigestPayloadRecord;
        clonedFeed.count = count;
        nextActiveFeeds.push(clonedFeed);
      }
      for (const [feedId, count] of retainedFeedCounts) {
        if (count <= 0 || seenFeedIds.has(feedId)) continue;
        seenFeedIds.add(feedId);
        nextActiveFeeds.push({
          feedId,
          title: retainedFeedTitles.get(feedId) ?? 'Unknown Feed',
          count,
        });
      }
      nextActiveFeeds.sort((a, b) => {
        const countDiff = Number(b.count ?? 0) - Number(a.count ?? 0);
        if (countDiff !== 0) return countDiff;
        const titleDiff = String(a.title ?? '').localeCompare(
          String(b.title ?? ''),
        );
        return titleDiff !== 0
          ? titleDiff
          : String(a.feedId ?? '').localeCompare(String(b.feedId ?? ''));
      });
      record.activeFeeds = nextActiveFeeds;
    }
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
  const authDiff =
    Number(isAuthoritativeDigestRecord(b)) -
    Number(isAuthoritativeDigestRecord(a));
  if (authDiff !== 0) return authDiff;
  const liveDiff =
    Number(!isHistoricalDigestRecord(b)) - Number(!isHistoricalDigestRecord(a));
  if (liveDiff !== 0) return liveDiff;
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

function mergePreviousDigestArticleMetadata(
  nextPayload: OfflineJsonValue,
  previousPayload: OfflineJsonValue | undefined,
): void {
  const prevRecord = asObjectRecord(previousPayload);
  const nextRecord = asObjectRecord(nextPayload);
  if (!prevRecord || !nextRecord) return;

  const metaById = new Map<
    string,
    { author?: OfflineJsonValue; summary?: string | null }
  >();
  const collectArticle = (raw: unknown) => {
    const art = asObjectRecord(raw);
    if (!art || typeof art.id !== 'string' || !art.id) return;
    const hasAuthor = typeof art.author === 'string' && art.author.trim();
    const clippedSummary = clipDigestArticleSummary(art.summary);
    const hasSummary = Boolean(clippedSummary);
    if (!hasAuthor && !hasSummary) return;
    const existing = metaById.get(art.id) ?? {};
    if (existing.author === undefined && hasAuthor) {
      existing.author = art.author;
    }
    if (existing.summary === undefined && hasSummary) {
      existing.summary = clippedSummary;
    }
    metaById.set(art.id, existing);
  };
  const collectStories = (stories: unknown) => {
    if (!Array.isArray(stories)) return;
    for (const entry of stories) {
      const story = asObjectRecord(entry);
      if (story) collectArticle(story.article);
    }
  };

  if (Array.isArray(prevRecord.allArticles)) {
    for (const item of prevRecord.allArticles) collectArticle(item);
  }
  collectStories(prevRecord.topStories);
  collectStories(prevRecord.missedStories);
  const prevBriefing = asObjectRecord(prevRecord.briefing);
  if (prevBriefing) {
    collectStories(prevBriefing.topSignal);
    collectStories(prevBriefing.worthYourTime);
    collectStories(prevBriefing.whatChanged);
  }
  if (Array.isArray(prevRecord.themes)) {
    for (const rawTheme of prevRecord.themes) {
      const theme = asObjectRecord(rawTheme);
      if (Array.isArray(theme?.articles)) {
        for (const item of theme.articles) collectArticle(item);
      }
    }
  }

  if (metaById.size === 0) return;

  const applyArticle = (raw: unknown) => {
    const art = asObjectRecord(raw);
    if (!art || typeof art.id !== 'string' || !art.id) return;
    const meta = metaById.get(art.id);
    if (!meta) return;
    if (art.author === undefined && meta.author !== undefined) {
      art.author = meta.author;
    }
    if (art.summary === undefined && meta.summary !== undefined) {
      art.summary = meta.summary;
    }
  };
  const applyStories = (stories: unknown) => {
    if (!Array.isArray(stories)) return;
    for (const entry of stories) {
      const story = asObjectRecord(entry);
      if (story) applyArticle(story.article);
    }
  };

  if (Array.isArray(nextRecord.allArticles)) {
    for (const item of nextRecord.allArticles) applyArticle(item);
  }
  applyStories(nextRecord.topStories);
  applyStories(nextRecord.missedStories);
  const nextBriefing = asObjectRecord(nextRecord.briefing);
  if (nextBriefing) {
    applyStories(nextBriefing.topSignal);
    applyStories(nextBriefing.worthYourTime);
    applyStories(nextBriefing.whatChanged);
  }
  if (Array.isArray(nextRecord.themes)) {
    for (const rawTheme of nextRecord.themes) {
      const theme = asObjectRecord(rawTheme);
      if (Array.isArray(theme?.articles)) {
        for (const item of theme.articles) applyArticle(item);
      }
    }
  }
}

export async function cacheDigest(
  userScope: string,
  digest: OfflineDigest,
  limits: OfflineStorageLimits = {},
  options: { preserveArticleOrder?: boolean } & CacheWriteOptions = {},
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
    const boundedPayload = boundOfflineDigestPayload(digest.payload, options);
    const incomingIsAuthoritative =
      isAuthoritativeDigestPayload(boundedPayload);
    const incomingIsFallback = isFallbackDigestPayload(boundedPayload);
    const incomingSlotKey = getDigestSlotKey({
      id: digest.id,
      payload: boundedPayload,
    });

    // Protect existing authoritative (AI or intentional heuristic) briefings from transient fallback errors.
    if (
      incomingIsFallback &&
      incomingSlotKey !== null &&
      existing.some(
        (item) =>
          isAuthoritativeDigestRecord(item) &&
          getDigestSlotKey(item) === incomingSlotKey,
      )
    ) {
      return;
    }

    const existingByKey = new Map(existing.map((item) => [item.key, item]));
    const targetKey = scopedKey(scope, digest.id);
    const boundedRecord = asObjectRecord(boundedPayload);
    const shouldDedupeWindowSlot =
      incomingSlotKey !== null && boundedRecord?.isHistorical !== true;

    const merged = new Map<string, CachedDigest>();
    let previous: CachedDigest | undefined;

    for (const item of existing) {
      if (item.key === targetKey) {
        previous = item;
        continue;
      }
      const itemRecord = asObjectRecord(item.payload);
      if (
        shouldDedupeWindowSlot &&
        itemRecord?.isHistorical !== true &&
        getDigestSlotKey(item) === incomingSlotKey
      ) {
        if (!previous || item.updatedAt > previous.updatedAt) {
          previous = item;
        }
        continue;
      }
      merged.set(item.key, item);
    }

    // Prevent overwriting an authoritative briefing at the same key with a transient fallback payload.
    if (
      previous &&
      isAuthoritativeDigestRecord(previous) &&
      incomingIsFallback
    ) {
      return;
    }

    if (previous) {
      mergePreviousDigestArticleMetadata(boundedPayload, previous.payload);
    }

    const maxExistingUpdatedAt = existing.reduce(
      (max, item) => Math.max(max, item.updatedAt),
      0,
    );
    const timestamp = incomingIsAuthoritative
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

    const authoritativeKept = prioritized.filter(isAuthoritativeDigestRecord);
    const nonAuthoritativeKept = prioritized.filter(
      (item) => !isAuthoritativeDigestRecord(item),
    );
    if (authoritativeKept.length > 0 && nonAuthoritativeKept.length > 0) {
      const minAuthoritativeUpdatedAt = authoritativeKept.reduce(
        (min, item) => Math.min(min, item.updatedAt),
        Infinity,
      );
      let ceiling = minAuthoritativeUpdatedAt - 1;
      for (let i = 0; i < nonAuthoritativeKept.length; i += 1) {
        if (nonAuthoritativeKept[i].updatedAt > ceiling) {
          nonAuthoritativeKept[i] = {
            ...nonAuthoritativeKept[i],
            updatedAt: ceiling,
          };
        }
        ceiling = nonAuthoritativeKept[i].updatedAt - 1;
      }
    }

    const kept = [...authoritativeKept, ...nonAuthoritativeKept];
    const keptKeys = new Set(kept.map((item) => item.key));
    const deleteKeys = existing
      .filter((item) => !keptKeys.has(item.key))
      .map((item) => item.key);
    let recordsToWrite = kept.filter(
      (item) => existingByKey.get(item.key) !== item,
    );
    const deleteKeySet = new Set(deleteKeys);
    const excludeDigestKeys = new Set([targetKey]);
    if (generation !== clearGeneration) return;
    await withQuotaRecovery(
      () =>
        replaceRecords('digests', recordsToWrite, [...deleteKeySet], options),
      async (pass) => {
        const eviction = await evictCachedDataForQuotaInternal(scope, pass, {
          excludeDigestKeys,
        });
        if (eviction.deletedDigestKeys.size > 0) {
          recordsToWrite = recordsToWrite.filter(
            (item) => !eviction.deletedDigestKeys.has(item.key),
          );
          for (const key of eviction.deletedDigestKeys) {
            if (existingByKey.has(key)) deleteKeySet.add(key);
          }
        }
        return eviction.freed;
      },
    );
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

function syncDigestBooleanOrNumberFlag(
  existingValue: unknown,
  nextFlag: boolean,
): boolean | number {
  if (typeof existingValue === 'number') {
    return nextFlag ? 1 : 0;
  }
  return nextFlag;
}

export function reconcileDigestPayloadWithOfflineState(
  payload: OfflineJsonValue,
  articlesById: ReadonlyMap<string, OfflineArticle>,
  activeByArticleId: ReadonlyMap<string, OfflineMutation[]>,
  defaultHideOnOpen: boolean,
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
    const artId = typeof art.id === 'string' ? art.id.trim() : '';
    if (!artId) {
      return { keep: true, article: art };
    }

    const cachedArt = articlesById.get(artId);
    const activeMutations = activeByArticleId.get(artId);
    const hasOfflineState =
      cachedArt !== undefined || Boolean(activeMutations?.length);

    if (!hasOfflineState) {
      if (
        isFlagTrue(art.rejected) ||
        isFlagTrue(art.thumbs_down) ||
        (isFlagTrue(art.hidden) && !isFlagTrue(art.read))
      ) {
        changed = true;
        removedIds.add(artId);
        return { keep: false, article: null };
      }
      return { keep: true, article: art };
    }

    const baseArticle: OfflineArticle = {
      id: artId,
      url:
        cachedArt?.url ||
        (typeof art.url === 'string' ? art.url : '') ||
        `https://offline.local/${encodeURIComponent(artId)}`,
      title:
        cachedArt?.title ||
        (typeof art.title === 'string' ? art.title : 'Untitled'),
      read:
        cachedArt?.read !== undefined ? cachedArt.read : isFlagTrue(art.read),
      saved:
        cachedArt?.saved !== undefined
          ? cachedArt.saved
          : isFlagTrue(art.saved),
      hidden:
        cachedArt?.hidden !== undefined
          ? cachedArt.hidden
          : isFlagTrue(art.hidden),
      hide_on_open:
        cachedArt?.hide_on_open !== undefined
          ? cachedArt.hide_on_open
          : isFlagTrue(art.hidden) && isFlagTrue(art.read),
      hide_reason:
        cachedArt?.hide_reason !== undefined
          ? cachedArt.hide_reason
          : isFlagTrue(art.hidden) && isFlagTrue(art.read)
            ? 'hide_on_open'
            : null,
      rejected:
        cachedArt?.rejected !== undefined
          ? cachedArt.rejected
          : isFlagTrue(art.rejected),
      thumbs_up:
        cachedArt?.thumbs_up !== undefined
          ? cachedArt.thumbs_up
          : isFlagTrue(art.thumbs_up),
      thumbs_down:
        cachedArt?.thumbs_down !== undefined
          ? cachedArt.thumbs_down
          : isFlagTrue(art.thumbs_down),
      boosted:
        cachedArt?.boosted !== undefined
          ? cachedArt.boosted
          : isFlagTrue(art.boosted),
      cleared_at: cachedArt?.cleared_at ?? null,
    };

    const resolved = applyPendingIntentFromIndex(
      baseArticle,
      activeByArticleId,
      defaultHideOnOpen,
    );

    const nextRead = isFlagTrue(resolved.read);
    const nextSaved = isFlagTrue(resolved.saved);
    const nextHidden = isFlagTrue(resolved.hidden);
    const nextRejected =
      isFlagTrue(resolved.rejected) || isFlagTrue(resolved.thumbs_down);
    const nextThumbsUp = isFlagTrue(resolved.thumbs_up);
    const nextThumbsDown = isFlagTrue(resolved.thumbs_down);
    const nextBoosted = isFlagTrue(resolved.boosted);

    if (resolved.cleared_at != null && !nextSaved) {
      changed = true;
      removedIds.add(artId);
      return { keep: false, article: null };
    }

    const isPureHideOnOpenRead =
      nextRead &&
      (Boolean(resolved.hide_on_open) ||
        resolved.hide_reason === 'hide_on_open') &&
      resolved.hide_reason !== 'manual_hide' &&
      resolved.hide_reason !== 'preference_model' &&
      resolved.hide_reason !== 'filter_rule' &&
      resolved.hide_reason !== 'rejected';

    if (nextRejected || (nextHidden && !isPureHideOnOpenRead)) {
      changed = true;
      removedIds.add(artId);
      return { keep: false, article: null };
    }

    const syncedRead = syncDigestBooleanOrNumberFlag(art.read, nextRead);
    const syncedSaved = syncDigestBooleanOrNumberFlag(art.saved, nextSaved);
    const syncedHidden = syncDigestBooleanOrNumberFlag(art.hidden, nextHidden);
    const syncedThumbsUp =
      art.thumbs_up !== undefined || nextThumbsUp
        ? syncDigestBooleanOrNumberFlag(art.thumbs_up ?? 0, nextThumbsUp)
        : undefined;
    const syncedThumbsDown =
      art.thumbs_down !== undefined || nextThumbsDown
        ? syncDigestBooleanOrNumberFlag(art.thumbs_down ?? 0, nextThumbsDown)
        : undefined;
    const syncedBoosted =
      art.boosted !== undefined || nextBoosted
        ? syncDigestBooleanOrNumberFlag(art.boosted ?? 0, nextBoosted)
        : undefined;

    if (
      syncedRead !== art.read ||
      syncedSaved !== art.saved ||
      syncedHidden !== art.hidden ||
      (syncedThumbsUp !== undefined && syncedThumbsUp !== art.thumbs_up) ||
      (syncedThumbsDown !== undefined &&
        syncedThumbsDown !== art.thumbs_down) ||
      (syncedBoosted !== undefined && syncedBoosted !== art.boosted)
    ) {
      changed = true;
      return {
        keep: true,
        article: {
          ...art,
          read: syncedRead,
          saved: syncedSaved,
          hidden: syncedHidden,
          ...(syncedThumbsUp !== undefined
            ? { thumbs_up: syncedThumbsUp }
            : {}),
          ...(syncedThumbsDown !== undefined
            ? { thumbs_down: syncedThumbsDown }
            : {}),
          ...(syncedBoosted !== undefined ? { boosted: syncedBoosted } : {}),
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

  if (!changed) {
    return { changed: false, empty: false, payload };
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
      if (articleIds.length === 0) {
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
        feedIds: feedIds.length > 0 ? feedIds : rawFeedIds,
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
  if (removedIds.size > 0 && hadAllArticles && Array.isArray(nextAllArticles)) {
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
      const prevWindow = Math.max(
        totalArticles,
        Number(prevInclusion.windowArticles) || 0,
      );
      nextRecord.inclusionCounts = {
        ...prevInclusion,
        windowArticles: prevWindow,
        excludedArticles: Math.max(0, prevWindow - totalArticles),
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
  if (empty) {
    nextRecord.synthesisStatus = 'empty';
  }

  return {
    changed: true,
    empty,
    payload: nextRecord as OfflineJsonValue,
  };
}

export async function reconcileCachedDigestsWithOfflineState(
  userScope: string,
  digests?: ReadonlyArray<CachedDigest>,
): Promise<CachedDigest[]> {
  const scope = normalizeOfflineScope(userScope);
  const sourceDigests = digests ? [...digests] : await getCachedDigests(scope);
  if (sourceDigests.length === 0) return [];
  const [articles, pending, globalSettings] = await Promise.all([
    getScopedArticles(scope),
    getAllRecords<OfflineMutation>('outbox'),
    getOfflineGlobalSettingsInternal(scope),
  ]);
  const articlesById = new Map<string, OfflineArticle>();
  for (const article of articles) {
    if (article.id) {
      articlesById.set(article.id, article);
    }
  }
  const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
  if (articlesById.size === 0 && activeByArticleId.size === 0) {
    return sourceDigests;
  }
  const reconciled: CachedDigest[] = [];
  for (const digest of sourceDigests) {
    const result = reconcileDigestPayloadWithOfflineState(
      digest.payload,
      articlesById,
      activeByArticleId,
      globalSettings.hideOnOpen,
    );
    reconciled.push(
      result.changed ? { ...digest, payload: result.payload } : digest,
    );
  }
  return reconciled;
}

export async function reconcileCachedDigestsInStore(
  userScope: string,
): Promise<void> {
  const generation = clearGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const existingDigests = (
      await getAllRecords<CachedDigest>('digests')
    ).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
    if (existingDigests.length === 0) return;
    const [articles, pending, globalSettings] = await Promise.all([
      getScopedArticles(scope),
      getAllRecords<OfflineMutation>('outbox'),
      getOfflineGlobalSettingsInternal(scope),
    ]);
    if (generation !== clearGeneration) return;
    const articlesById = new Map<string, OfflineArticle>();
    for (const article of articles) {
      if (article.id) articlesById.set(article.id, article);
    }
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    if (articlesById.size === 0 && activeByArticleId.size === 0) return;
    const updated: CachedDigest[] = [];
    for (const digest of existingDigests) {
      const res = reconcileDigestPayloadWithOfflineState(
        digest.payload,
        articlesById,
        activeByArticleId,
        globalSettings.hideOnOpen,
      );
      if (!res.changed) continue;
      updated.push({
        ...digest,
        payload: res.payload,
      });
    }
    if (updated.length > 0) {
      let pendingUpdated = updated;
      await withQuotaRecovery(
        () => replaceRecords('digests', pendingUpdated, []),
        async (pass) => {
          const eviction = await evictCachedDataForQuotaInternal(scope, pass);
          if (eviction.deletedDigestKeys.size > 0) {
            pendingUpdated = pendingUpdated.filter(
              (item) => !eviction.deletedDigestKeys.has(item.key),
            );
          }
          return eviction.freed;
        },
      );
    }
  });
}

let latestSnapshotCommit: symbol | undefined;

function snapshotEtagKey(scope: string): string {
  return `${SNAPSHOT_ETAG_PREFIX}${scope}`;
}

export async function cacheOfflineSnapshot(
  userScope: string,
  snapshot: OfflineLibrarySnapshot,
  limits: OfflineStorageLimits = {},
  expectedGeneration = clearGeneration,
  etag?: string,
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
  let acceptedScope: string | undefined;
  const commit = Symbol();
  await serialize(async () => {
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const { hideOnOpen: defaultHideOnOpen } =
      await getOfflineGlobalSettingsInternal(scope);

    const normalizedLimits = normalizeLimits(limits);
    const watermarkEval = await evaluateServerWatermark(
      scope,
      snapshot.serverStateAt,
      generation,
      {
        serverRevision: snapshot.serverRevision,
        stateLineageId: snapshot.stateLineageId,
        stateHistoryAnchor: snapshot.stateHistoryAnchor,
        stateAnchorPresent: snapshot.stateAnchorPresent,
        hasIncomingAnchorField: 'stateHistoryAnchor' in snapshot,
      },
    );
    if (generation !== clearGeneration) return;

    const etagKey = snapshotEtagKey(scope);
    if (
      typeof snapshot.snapshotAt === 'number' &&
      Number.isFinite(snapshot.snapshotAt) &&
      snapshot.snapshotAt > 0
    ) {
      const snapshotKey = `last-snapshot-at:${scope}`;
      const savedSnapshotKey = `last-saved-snapshot-at:${scope}`;
      const incomingSnapshotAt = snapshot.snapshotAt;
      const shouldUpdateSavedSnapshot =
        watermarkEval.isRollback || Array.isArray(snapshot.savedArticles);
      const readKeys = shouldUpdateSavedSnapshot
        ? [snapshotKey, savedSnapshotKey, etagKey]
        : [snapshotKey, etagKey];
      const acceptedSnapshotMeta = await updateMetaValues(
        readKeys,
        (values) => {
          if (generation !== clearGeneration) {
            return { result: false };
          }
          const prevSnapshotAt = values.get(snapshotKey);
          if (
            !watermarkEval.isRollback &&
            typeof prevSnapshotAt === 'number' &&
            Number.isFinite(prevSnapshotAt) &&
            incomingSnapshotAt < prevSnapshotAt
          ) {
            return { result: false };
          }
          const normalizedSnapshotAt = Math.floor(incomingSnapshotAt);
          const writes: Array<readonly [string, OfflineMetaValue]> = [
            [snapshotKey, normalizedSnapshotAt],
          ];
          // An empty slot marks this snapshot as being applied. A local cache
          // write in any tab or the worker deletes it, so no ETag is stored.
          if (etag || values.get(etagKey)) writes.push([etagKey, '']);
          if (shouldUpdateSavedSnapshot) {
            const prevSavedAt = values.get(savedSnapshotKey);
            if (
              watermarkEval.isRollback ||
              typeof prevSavedAt !== 'number' ||
              !Number.isFinite(prevSavedAt) ||
              normalizedSnapshotAt > prevSavedAt
            ) {
              writes.push([savedSnapshotKey, normalizedSnapshotAt]);
            }
          }
          return { writes, result: true };
        },
      );
      if (!acceptedSnapshotMeta || generation !== clearGeneration) return;
    } else {
      if (watermarkEval.isRollback) {
        await putMetaValues([
          [`last-snapshot-at:${scope}`, 0],
          [`last-saved-snapshot-at:${scope}`, 0],
        ]);
      }
      if (etag || (await getMetaValue(etagKey))) {
        await putMetaValue(etagKey, '');
      }
      if (generation !== clearGeneration) return;
    }
    latestSnapshotCommit = commit;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const initialActiveByArticleId = buildActiveMutationsByArticleId(
      scope,
      pending,
    );
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const failedSaveIds = getFailedSaveArticleIds(scope, pending);
    const hasAuthoritativeSavedList =
      Array.isArray(snapshot.savedArticles) ||
      Array.isArray(snapshot.savedArticleIds);
    const serverSavedIds = new Set(
      [
        ...(snapshot.savedArticles ?? []).map((article) => article.id),
        ...(snapshot.savedArticleIds ?? []).filter(
          (id): id is string => typeof id === 'string',
        ),
      ].filter(Boolean),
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
    const hasAuthoritativeHistoryList = Array.isArray(snapshot.historyArticles);

    const feedOrRecoveryIds = new Set(
      [
        ...(snapshot.articles ?? []),
        ...(snapshot.recoveryArticles ?? []),
        ...(snapshot.historyArticles ?? []),
      ]
        .map((article) => article.id)
        .filter(Boolean),
    );
    const rawIncomingIds = new Set(
      [
        ...(snapshot.articles ?? []),
        ...(snapshot.recoveryArticles ?? []),
        ...(snapshot.savedArticles ?? []),
        ...(snapshot.historyArticles ?? []),
      ]
        .map((article) => article.id)
        .concat(
          (snapshot.savedArticleIds ?? []).filter(
            (id): id is string => typeof id === 'string',
          ),
        )
        .filter(Boolean),
    );
    const woken = await wakeRegeneratedSaves(
      scope,
      pending,
      rawIncomingIds,
      generation,
    );
    shouldReplay = requeued || woken;

    const activeByArticleId =
      requeued || woken
        ? buildActiveMutationsByArticleId(scope, pending)
        : initialActiveByArticleId;
    const materializedSavedIds = new Set(
      (snapshot.savedArticles ?? [])
        .map((article) => article.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const newerOnlineSaveKeys = watermarkEval.isRollback
      ? new Set<string>()
      : getNewerSettledOnlineSaveKeys(scope, {
          snapshotRevision: snapshot.serverRevision,
          snapshotAt: snapshot.snapshotAt,
        });
    const onlineSaveKeys = getProtectedOnlineSaveKeys(scope, {
      snapshotRevision: snapshot.serverRevision,
      snapshotAt: snapshot.snapshotAt,
      incomingIds: materializedSavedIds,
      ...(savedSnapshotIds ? { serverSavedIds: savedSnapshotIds } : {}),
    });
    const currentPendingSaveKeys = getPendingSaveKeys(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      currentPendingSaveKeys,
      getFailedSaveArticleIds(scope, pending),
      onlineSaveKeys,
      defaultHideOnOpen,
    );
    const pendingArticleKeys = getPendingArticleKeys(scope, pending);

    const incomingArticles = [
      ...(snapshot.articles ?? []).map((article) =>
        savedSnapshotIds && article.saved === undefined
          ? {
              ...article,
              saved:
                savedSnapshotIds.has(article.id) ||
                protectedSavedKeys.has(scopedKey(scope, article.id)),
            }
          : article,
      ),
      ...(snapshot.recoveryArticles ?? []).map((article) =>
        savedSnapshotIds && article.saved === undefined
          ? {
              ...article,
              saved:
                savedSnapshotIds.has(article.id) ||
                protectedSavedKeys.has(scopedKey(scope, article.id)),
            }
          : article,
      ),
      ...(snapshot.savedArticles ?? []).map((article) => ({
        ...article,
        saved: true,
      })),
      ...(snapshot.historyArticles ?? []).map((article) => ({
        ...article,
        read: true,
        history_cached: true,
      })),
    ];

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
      const preserveNewerSavedAt =
        newerOnlineSaveKeys.has(key) &&
        typeof previous?.saved_at === 'number' &&
        Number.isFinite(previous.saved_at) &&
        (typeof article.saved_at !== 'number' ||
          !Number.isFinite(article.saved_at) ||
          previous.saved_at > article.saved_at);
      const mergedBase = applyProtectedOnlineSave(
        mergeArticleWithPrevious(article, previous, {
          local_only: false,
          ...(article.saved === undefined &&
          !hasAuthoritativeSavedList &&
          previous?.saved !== undefined
            ? { saved: previous.saved }
            : {}),
          ...(preserveNewerSavedAt ? { saved_at: previous.saved_at } : {}),
          ...(syncedStamp !== undefined
            ? { syncedServerStateAt: syncedStamp }
            : {}),
        }),
        key,
        onlineSaveKeys,
        previous,
      );
      const hasPendingBoost = hasActiveBoostMutation(
        article.id,
        activeByArticleId,
      );
      const withLocalIntent = applyPendingIntentFromIndex(
        mergedBase,
        activeByArticleId,
        defaultHideOnOpen,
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
          {
            ...withLocalIntent,
            preBoostState: hasPendingBoost
              ? (previous?.preBoostState ?? capturePreBoostState(mergedBase))
              : null,
          },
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
        defaultHideOnOpen,
      );
      const isServerSaved = savedSnapshotIds?.has(previous.id) ?? false;
      const isProtectedSaved = protectedSavedKeys.has(previous.key);
      const preserveExistingSavedWhenOmitted =
        (!hasAuthoritativeSavedList || isServerSaved) &&
        resolvedPrevious.saved === true;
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
          defaultHideOnOpen,
        );
        reconciled.set(
          previous.key,
          makeCachedArticle(
            scope,
            {
              ...withLocalIntent,
              preBoostState: hasActiveBoostMutation(
                previous.id,
                activeByArticleId,
              )
                ? (previous.preBoostState ?? capturePreBoostState(previous))
                : null,
              local_only: hasAuthoritativeSavedList
                ? withLocalIntent.saved === true &&
                  !isServerSaved &&
                  (Boolean(previous.local_only) ||
                    currentPendingSaveKeys.has(previous.key))
                : Boolean(previous.local_only),
            },
            previous,
            timestamp,
          ),
        );
        continue;
      }
      const preserveExistingHistoryWhenOmitted =
        !hasAuthoritativeHistoryList &&
        resolvedPrevious.history_cached === true &&
        matchesOfflineVisibility(resolvedPrevious, 'history');
      if (
        preserveExistingHistoryWhenOmitted ||
        (previous.read === true &&
          previous.saved !== true &&
          previous.cleared_at == null &&
          previous.feed_enabled !== false &&
          !isCachedRecoveryCandidate(previous) &&
          previous.body_origin === 'crawled')
      ) {
        reconciled.set(
          previous.key,
          makeCachedArticle(
            scope,
            { ...resolvedPrevious, preBoostState: null },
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
      new Set(
        [...onlineSaveKeys].filter(
          (key) =>
            !currentPendingSaveKeys.has(key) &&
            !reconciled.get(key)?.local_only,
        ),
      ),
    );
    if (generation !== clearGeneration) return;
    await commitArticleChanges(existing, kept, { keepSnapshotEtag: true });
    acceptedScope = scope;
  });

  if (shouldReplay && generation === clearGeneration) dispatchOutboxReplay();

  if (acceptedScope && generation === clearGeneration) {
    for (const digest of [...(snapshot.digests ?? [])].reverse()) {
      if (generation !== clearGeneration) break;
      await cacheDigest(
        userScope,
        digest,
        limits,
        { preserveArticleOrder: true, keepSnapshotEtag: true },
        generation,
      );
    }
  }
  if (etag && acceptedScope) {
    const scope = acceptedScope;
    await serialize(async () => {
      if (
        generation === clearGeneration &&
        latestSnapshotCommit === commit &&
        inFlightClears === 0
      ) {
        const etagKey = snapshotEtagKey(scope);
        await updateMetaValues([etagKey], (values) => ({
          writes: values.get(etagKey) === '' ? [[etagKey, etag]] : [],
          result: undefined,
        }));
      }
    });
  }
}

function normalizeOptionalArticleSort(
  value: unknown,
): OfflineArticleSort | null {
  return value === 'ranked' || value === 'newest' || value === 'oldest'
    ? value
    : null;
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
          ...(typeof feed.url === 'string' ? { url: feed.url } : {}),
          ...(feed.site_url !== undefined
            ? {
                site_url:
                  typeof feed.site_url === 'string' &&
                  feed.site_url.trim().length > 0
                    ? feed.site_url.trim()
                    : null,
              }
            : {}),
          title: typeof feed.title === 'string' ? feed.title : 'Untitled',
          icon_url: typeof feed.icon_url === 'string' ? feed.icon_url : null,
          category:
            typeof feed.category === 'string' && feed.category.trim().length > 0
              ? feed.category.trim()
              : null,
          ...(feed.enabled !== undefined
            ? {
                enabled: feed.enabled === false || feed.enabled === 0 ? 0 : 1,
              }
            : {}),
          ...(feed.default_sort !== undefined
            ? {
                default_sort: normalizeOptionalArticleSort(feed.default_sort),
              }
            : {}),
          ...(feed.poll_suspended_reason !== undefined
            ? {
                poll_suspended_reason:
                  typeof feed.poll_suspended_reason === 'string' &&
                  feed.poll_suspended_reason.trim().length > 0
                    ? feed.poll_suspended_reason.trim()
                    : null,
              }
            : {}),
          ...(feed.last_http_status !== undefined
            ? {
                last_http_status:
                  typeof feed.last_http_status === 'number' &&
                  Number.isFinite(feed.last_http_status)
                    ? Math.trunc(feed.last_http_status)
                    : null,
              }
            : {}),
          ...(feed.redirected_from_url !== undefined
            ? {
                redirected_from_url:
                  typeof feed.redirected_from_url === 'string' &&
                  feed.redirected_from_url.trim().length > 0
                    ? feed.redirected_from_url.trim()
                    : null,
              }
            : {}),
          ...(feed.error_count !== undefined
            ? {
                error_count:
                  typeof feed.error_count === 'number' &&
                  Number.isFinite(feed.error_count) &&
                  feed.error_count >= 0
                    ? Math.floor(feed.error_count)
                    : 0,
              }
            : {}),
          ...(feed.last_fetch_status !== undefined
            ? {
                last_fetch_status:
                  typeof feed.last_fetch_status === 'string' &&
                  feed.last_fetch_status.trim().length > 0
                    ? feed.last_fetch_status.trim()
                    : null,
              }
            : {}),
          ...(feed.last_fetch_at !== undefined
            ? {
                last_fetch_at:
                  typeof feed.last_fetch_at === 'number' &&
                  Number.isFinite(feed.last_fetch_at)
                    ? Math.trunc(feed.last_fetch_at)
                    : null,
              }
            : {}),
          ...(feed.last_error !== undefined
            ? {
                last_error:
                  typeof feed.last_error === 'string' ? feed.last_error : null,
              }
            : {}),
          unread_count:
            typeof feed.unread_count === 'number' &&
            Number.isFinite(feed.unread_count) &&
            feed.unread_count >= 0
              ? Math.floor(feed.unread_count)
              : 0,
          ...(feed.saved_count !== undefined
            ? {
                saved_count:
                  typeof feed.saved_count === 'number' &&
                  Number.isFinite(feed.saved_count) &&
                  feed.saved_count >= 0
                    ? Math.floor(feed.saved_count)
                    : 0,
              }
            : {}),
          ...(feed.visible_count !== undefined
            ? {
                visible_count:
                  typeof feed.visible_count === 'number' &&
                  Number.isFinite(feed.visible_count) &&
                  feed.visible_count >= 0
                    ? Math.floor(feed.visible_count)
                    : 0,
              }
            : {}),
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
          ...(summary.globalSettings.markReadOnScroll !== undefined
            ? {
                markReadOnScroll: Boolean(
                  summary.globalSettings.markReadOnScroll,
                ),
              }
            : {}),
          ...(summary.globalSettings.defaultArticleSort === 'ranked' ||
          summary.globalSettings.defaultArticleSort === 'newest' ||
          summary.globalSettings.defaultArticleSort === 'oldest'
            ? { defaultArticleSort: summary.globalSettings.defaultArticleSort }
            : {}),
          ...(summary.globalSettings.defaultFeedFilter === 'all' ||
          summary.globalSettings.defaultFeedFilter === 'unread'
            ? { defaultFeedFilter: summary.globalSettings.defaultFeedFilter }
            : {}),
          ...(summary.globalSettings.keywordSpotlights !== undefined
            ? {
                keywordSpotlights: parseStoredKeywordSpotlightsSetting(
                  summary.globalSettings.keywordSpotlights,
                ),
              }
            : {}),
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
      type: 'merge';
      targetFeedId: string;
      targetFeedTitle?: string | null;
      targetFeedCategory?: string | null;
      deletedArticleIds?: ReadonlyArray<string>;
    }
  | {
      type: 'update';
      enabled?: boolean;
      hideGlobally?: boolean;
      snoozedUntil?: number | null;
      title?: string | null;
      category?: string | null;
      openMode?: string | null;
      defaultSort?: OfflineArticleSort | null;
      audioPlaybackRate?: number | null;
      audioSkipIntroSecs?: number | null;
      audioSkipOutroSecs?: number | null;
    };

type ResolvedMergeTargetMetadata = {
  feed_title: string | null;
  feed_url: string | null;
  feed_site_url: string | null;
  feed_category: string | null;
  feed_language: string | null;
  feed_open_mode: string | null;
  feed_default_sort: OfflineArticleSort | null;
  feed_enabled: boolean | number | null;
  feed_hide_globally: boolean | number | null;
  feed_snoozed_until: number | null;
  feed_audio_playback_rate: number | null;
  feed_audio_skip_intro_secs: number | null;
  feed_audio_skip_outro_secs: number | null;
};

function resolveMergeTargetMetadata(
  action: Extract<ReconcileCachedFeedAction, { type: 'merge' }>,
  targetArticle: CachedArticle | undefined,
  targetLayoutFeed: CachedLayoutFeedItem | undefined,
): ResolvedMergeTargetMetadata {
  const normalizedActionTitle =
    typeof action.targetFeedTitle === 'string' &&
    action.targetFeedTitle.trim().length > 0
      ? action.targetFeedTitle.trim()
      : action.targetFeedTitle === null
        ? null
        : undefined;
  const normalizedActionCategory =
    typeof action.targetFeedCategory === 'string' &&
    action.targetFeedCategory.trim().length > 0
      ? action.targetFeedCategory.trim()
      : action.targetFeedCategory === null
        ? null
        : undefined;

  const feedTitle =
    (typeof targetArticle?.feed_title === 'string' &&
    targetArticle.feed_title.trim().length > 0
      ? targetArticle.feed_title
      : undefined) ??
    (typeof targetLayoutFeed?.title === 'string' &&
    targetLayoutFeed.title.trim().length > 0
      ? targetLayoutFeed.title
      : undefined) ??
    normalizedActionTitle ??
    null;

  const feedCategory =
    targetArticle?.feed_category !== undefined
      ? targetArticle.feed_category
      : targetLayoutFeed !== undefined
        ? targetLayoutFeed.category
        : normalizedActionCategory !== undefined
          ? normalizedActionCategory
          : null;

  const feedEnabled =
    targetArticle?.feed_enabled !== undefined
      ? targetArticle.feed_enabled
      : targetLayoutFeed?.enabled !== undefined
        ? targetLayoutFeed.enabled
        : true;

  const feedDefaultSort =
    targetArticle?.feed_default_sort !== undefined
      ? targetArticle.feed_default_sort
      : targetLayoutFeed?.default_sort !== undefined
        ? normalizeOptionalArticleSort(targetLayoutFeed.default_sort)
        : null;

  return {
    feed_title: feedTitle,
    feed_url: targetArticle?.feed_url ?? targetLayoutFeed?.url ?? null,
    feed_site_url:
      targetArticle?.feed_site_url ?? targetLayoutFeed?.site_url ?? null,
    feed_category: feedCategory,
    feed_language: targetArticle?.feed_language ?? null,
    feed_open_mode: targetArticle?.feed_open_mode ?? null,
    feed_default_sort: feedDefaultSort,
    feed_enabled: feedEnabled,
    feed_hide_globally: targetArticle?.feed_hide_globally ?? null,
    feed_snoozed_until: targetArticle?.feed_snoozed_until ?? null,
    feed_audio_playback_rate: targetArticle?.feed_audio_playback_rate ?? null,
    feed_audio_skip_intro_secs:
      targetArticle?.feed_audio_skip_intro_secs ?? null,
    feed_audio_skip_outro_secs:
      targetArticle?.feed_audio_skip_outro_secs ?? null,
  };
}

export type ReconcileCachedFeedUpdateEntry = {
  id: string;
  enabled?: boolean;
  hideGlobally?: boolean;
  snoozedUntil?: number | null;
  title?: string | null;
  category?: string | null;
  openMode?: string | null;
  defaultSort?: OfflineArticleSort | null;
};

// Only provided preferences are patched; an explicit null clears the override.
function feedAudioPatch(action: ReconcileCachedFeedAction) {
  if (action.type !== 'update') return {};
  return {
    ...(action.audioPlaybackRate !== undefined
      ? { feed_audio_playback_rate: action.audioPlaybackRate }
      : {}),
    ...(action.audioSkipIntroSecs !== undefined
      ? { feed_audio_skip_intro_secs: action.audioSkipIntroSecs }
      : {}),
    ...(action.audioSkipOutroSecs !== undefined
      ? { feed_audio_skip_outro_secs: action.audioSkipOutroSecs }
      : {}),
  };
}

function isFlagTrue(value: unknown): boolean {
  return value === true || value === 1;
}

function collectDigestFeedIds(record: Record<string, unknown>): Set<string> {
  const feedIds = new Set<string>();
  const addFromArticle = (rawArticle: unknown): void => {
    if (
      !rawArticle ||
      typeof rawArticle !== 'object' ||
      Array.isArray(rawArticle)
    ) {
      return;
    }
    const feedId = (rawArticle as Record<string, unknown>).feed_id;
    if (typeof feedId === 'string' && feedId.trim()) {
      feedIds.add(feedId);
    }
  };
  const addFromStoryArray = (rawStories: unknown): void => {
    if (!Array.isArray(rawStories)) return;
    for (const rawStory of rawStories) {
      if (
        rawStory &&
        typeof rawStory === 'object' &&
        !Array.isArray(rawStory)
      ) {
        addFromArticle((rawStory as Record<string, unknown>).article);
      }
    }
  };

  if (Array.isArray(record.allArticles)) {
    for (const item of record.allArticles) addFromArticle(item);
  }
  addFromStoryArray(record.topStories);
  addFromStoryArray(record.missedStories);
  if (
    record.briefing &&
    typeof record.briefing === 'object' &&
    !Array.isArray(record.briefing)
  ) {
    const briefingObj = record.briefing as Record<string, unknown>;
    addFromStoryArray(briefingObj.topSignal);
    addFromStoryArray(briefingObj.worthYourTime);
    addFromStoryArray(briefingObj.whatChanged);
  }
  if (Array.isArray(record.themes)) {
    for (const rawTheme of record.themes) {
      if (
        rawTheme &&
        typeof rawTheme === 'object' &&
        !Array.isArray(rawTheme)
      ) {
        const articles = (rawTheme as Record<string, unknown>).articles;
        if (Array.isArray(articles)) {
          for (const item of articles) addFromArticle(item);
        }
      }
    }
  }
  if (Array.isArray(record.activeFeeds)) {
    for (const rawFeed of record.activeFeeds) {
      if (rawFeed && typeof rawFeed === 'object' && !Array.isArray(rawFeed)) {
        const feedId = (rawFeed as Record<string, unknown>).feedId;
        if (typeof feedId === 'string' && feedId.trim()) {
          feedIds.add(feedId);
        }
      }
    }
  }
  if (Array.isArray(record.clusters)) {
    for (const rawCluster of record.clusters) {
      if (
        rawCluster &&
        typeof rawCluster === 'object' &&
        !Array.isArray(rawCluster)
      ) {
        const clusterFeedIds = (rawCluster as Record<string, unknown>).feedIds;
        if (Array.isArray(clusterFeedIds)) {
          for (const feedId of clusterFeedIds) {
            if (typeof feedId === 'string' && feedId.trim()) {
              feedIds.add(feedId);
            }
          }
        }
      }
    }
  }
  return feedIds;
}

function reconcileDigestPayloadForFeed(
  payload: OfflineJsonValue,
  feedId: string,
  action: ReconcileCachedFeedAction,
  context?: {
    actionsByFeedId?: ReadonlyMap<string, ReconcileCachedFeedAction>;
    previousFeedCategories?: ReadonlyMap<string, string | null>;
    mergeTargetMetaByFeedId?: ReadonlyMap<string, ResolvedMergeTargetMetadata>;
    nowMs?: number;
  },
): { changed: boolean; empty: boolean; payload: OfflineJsonValue } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { changed: false, empty: false, payload };
  }

  const record = payload as Record<string, unknown>;
  const mergeTargetFeedId =
    action.type === 'merge' ? action.targetFeedId.trim() : '';
  if (action.type === 'merge') {
    if (!mergeTargetFeedId) {
      return { changed: false, empty: false, payload };
    }
    if (
      record.isHistorical !== true &&
      typeof record.feedId === 'string' &&
      record.feedId.trim() === feedId
    ) {
      return { changed: true, empty: true, payload };
    }
  }
  const mergeDeletedIds = new Set<string>();
  if (action.type === 'merge' && action.deletedArticleIds) {
    for (const id of action.deletedArticleIds) {
      if (typeof id === 'string' && id.trim()) {
        mergeDeletedIds.add(id.trim());
      }
    }
  }
  let changed = false;
  const removedIds = new Set<string>();
  const normalizedActionCategory =
    action.type === 'update' && action.category !== undefined
      ? typeof action.category === 'string' && action.category.trim().length > 0
        ? action.category.trim()
        : null
      : undefined;

  const rawDigestCategory =
    record.isHistorical !== true &&
    typeof record.category === 'string' &&
    record.category.trim().length > 0
      ? record.category.trim()
      : null;
  const hasDigestCategory =
    typeof record.category === 'string' && record.category.trim().length > 0;
  const hasDigestFeedId =
    typeof record.feedId === 'string' && record.feedId.trim().length > 0;
  const isUnscopedDigest = !hasDigestCategory && !hasDigestFeedId;
  const isActivelySnoozedAction =
    action.type === 'update' &&
    isFeedSnoozed(action.snoozedUntil, context?.nowMs ?? now());
  const removeFeedFromUnscopedDigest =
    action.type === 'update' &&
    (action.hideGlobally === true || isActivelySnoozedAction) &&
    isUnscopedDigest;
  const digestCategoryKey = rawDigestCategory
    ? normalizeCategoryKey(rawDigestCategory)
    : '';
  let nextDigestCategory: string | null | undefined;
  let removeFeedFromCategoryDigest = false;

  if (
    digestCategoryKey &&
    action.type === 'update' &&
    normalizedActionCategory !== undefined
  ) {
    const targetCategoryKey = normalizeCategoryKey(normalizedActionCategory);
    if (normalizedActionCategory !== rawDigestCategory) {
      const digestFeedIds = collectDigestFeedIds(record);
      const prevFeedCategoryKey = normalizeCategoryKey(
        context?.previousFeedCategories?.get(feedId),
      );
      const feedMatchesCategoryDigest =
        digestFeedIds.has(feedId) || prevFeedCategoryKey === digestCategoryKey;

      if (feedMatchesCategoryDigest) {
        let siblingRemainsInDigestCategory = false;
        const isFeedMovingToTarget = (otherFeedId: string): boolean => {
          if (targetCategoryKey === digestCategoryKey) return true;
          const otherAction = context?.actionsByFeedId?.get(otherFeedId);
          if (!otherAction) return false;
          if (otherAction.type === 'delete' || otherAction.type === 'merge') {
            return true;
          }
          if (otherAction.type === 'update') {
            if (otherAction.enabled === false) return true;
            if (otherAction.category !== undefined) {
              const otherTarget =
                typeof otherAction.category === 'string' &&
                otherAction.category.trim().length > 0
                  ? otherAction.category.trim()
                  : null;
              return normalizeCategoryKey(otherTarget) === targetCategoryKey;
            }
          }
          return false;
        };

        if (digestFeedIds.size > 0) {
          for (const otherFeedId of digestFeedIds) {
            if (otherFeedId === feedId) continue;
            if (!isFeedMovingToTarget(otherFeedId)) {
              siblingRemainsInDigestCategory = true;
              break;
            }
          }
        }
        if (
          !siblingRemainsInDigestCategory &&
          context?.previousFeedCategories
        ) {
          for (const [otherFeedId, prevCat] of context.previousFeedCategories) {
            if (otherFeedId === feedId) continue;
            if (normalizeCategoryKey(prevCat) !== digestCategoryKey) continue;
            if (!isFeedMovingToTarget(otherFeedId)) {
              siblingRemainsInDigestCategory = true;
              break;
            }
          }
        }

        if (!siblingRemainsInDigestCategory) {
          if (normalizedActionCategory === null) {
            return {
              changed: true,
              empty: true,
              payload: { ...record, category: null } as OfflineJsonValue,
            };
          }
          nextDigestCategory = normalizedActionCategory;
          changed = true;
        } else {
          removeFeedFromCategoryDigest = true;
        }
      }
    }
  }

  if (digestCategoryKey && action.type === 'merge') {
    const digestFeedIds = collectDigestFeedIds(record);
    const prevFeedCategoryKey = normalizeCategoryKey(
      context?.previousFeedCategories?.get(feedId),
    );
    const feedMatchesCategoryDigest =
      digestFeedIds.has(feedId) || prevFeedCategoryKey === digestCategoryKey;
    const targetMeta = context?.mergeTargetMetaByFeedId?.get(feedId);
    const targetCategory = targetMeta
      ? targetMeta.feed_category
      : action.targetFeedCategory;
    if (
      feedMatchesCategoryDigest &&
      normalizeCategoryKey(targetCategory) !== digestCategoryKey
    ) {
      removeFeedFromCategoryDigest = true;
    }
  }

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
    if (action.type === 'delete' || removeFeedFromCategoryDigest) {
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }
    if (action.type === 'merge') {
      if (artId && mergeDeletedIds.has(artId)) {
        changed = true;
        removedIds.add(artId);
        return { keep: false, article: null };
      }
      const targetMeta = context?.mergeTargetMetaByFeedId?.get(feedId);
      const nextTitle =
        targetMeta?.feed_title !== undefined
          ? targetMeta.feed_title
          : action.targetFeedTitle !== undefined
            ? action.targetFeedTitle
            : undefined;
      const nextCategory =
        targetMeta?.feed_category !== undefined
          ? targetMeta.feed_category
          : action.targetFeedCategory !== undefined
            ? typeof action.targetFeedCategory === 'string' &&
              action.targetFeedCategory.trim().length > 0
              ? action.targetFeedCategory.trim()
              : null
            : undefined;
      changed = true;
      return {
        keep: true,
        article: {
          ...art,
          feed_id: mergeTargetFeedId,
          ...(nextTitle !== undefined ? { feed_title: nextTitle } : {}),
          ...(nextCategory !== undefined
            ? { feed_category: nextCategory }
            : {}),
          ...(targetMeta?.feed_open_mode !== undefined
            ? { feed_open_mode: targetMeta.feed_open_mode }
            : {}),
          ...(targetMeta?.feed_audio_playback_rate !== undefined
            ? {
                feed_audio_playback_rate: targetMeta.feed_audio_playback_rate,
              }
            : {}),
          ...(targetMeta?.feed_audio_skip_intro_secs !== undefined
            ? {
                feed_audio_skip_intro_secs:
                  targetMeta.feed_audio_skip_intro_secs,
              }
            : {}),
          ...(targetMeta?.feed_audio_skip_outro_secs !== undefined
            ? {
                feed_audio_skip_outro_secs:
                  targetMeta.feed_audio_skip_outro_secs,
              }
            : {}),
        },
      };
    }
    if (action.type === 'clear') {
      if (isFlagTrue(art.saved)) {
        return { keep: true, article: art };
      }
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }
    if (action.enabled === false || removeFeedFromUnscopedDigest) {
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }

    const nextTitle =
      action.title !== undefined ? action.title : art.feed_title;
    const nextCategory =
      normalizedActionCategory !== undefined
        ? normalizedActionCategory
        : art.feed_category;
    const nextOpenMode =
      action.openMode !== undefined ? action.openMode : art.feed_open_mode;
    const audioPatch = feedAudioPatch(action);
    if (
      nextTitle !== art.feed_title ||
      nextCategory !== art.feed_category ||
      nextOpenMode !== art.feed_open_mode ||
      Object.entries(audioPatch).some(([key, value]) => art[key] !== value)
    ) {
      changed = true;
      return {
        keep: true,
        article: {
          ...art,
          ...(action.title !== undefined ? { feed_title: action.title } : {}),
          ...(normalizedActionCategory !== undefined
            ? { feed_category: normalizedActionCategory }
            : {}),
          ...(action.openMode !== undefined
            ? { feed_open_mode: action.openMode }
            : {}),
          ...audioPatch,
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
              removeFeedFromCategoryDigest ||
              removeFeedFromUnscopedDigest ||
              (action.type === 'update' && action.enabled === false)
            ? rawFeedIds.filter((id) => id !== feedId)
            : action.type === 'merge'
              ? Array.from(
                  new Set(
                    rawFeedIds.map((id) =>
                      id === feedId ? mergeTargetFeedId : id,
                    ),
                  ),
                )
              : rawFeedIds;
      const representativeId =
        typeof cluster.representativeId === 'string' &&
        articleIds.includes(cluster.representativeId)
          ? cluster.representativeId
          : articleIds[0];
      const fallbackFeedIds =
        action.type === 'merge'
          ? Array.from(
              new Set(
                rawFeedIds.map((id) =>
                  id === feedId ? mergeTargetFeedId : id,
                ),
              ),
            )
          : rawFeedIds.filter((id) => id !== feedId);
      const nextFeedIds = feedIds.length > 0 ? feedIds : fallbackFeedIds;
      if (
        nextFeedIds.length !== rawFeedIds.length ||
        nextFeedIds.some((id, idx) => id !== rawFeedIds[idx])
      ) {
        changed = true;
      }
      const nextCluster = {
        ...cluster,
        representativeId,
        articleIds,
        feedIds: nextFeedIds,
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
    const targetEntryIndex =
      action.type === 'merge'
        ? record.activeFeeds.findIndex(
            (rawFeed) =>
              rawFeed &&
              typeof rawFeed === 'object' &&
              !Array.isArray(rawFeed) &&
              (rawFeed as Record<string, unknown>).feedId === mergeTargetFeedId,
          )
        : -1;
    let mergedSourceCount = 0;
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
      if (action.type === 'merge') {
        changed = true;
        const sourceCount = Math.max(0, Number(feedEntry.count || 0));
        if (targetEntryIndex >= 0) {
          mergedSourceCount += sourceCount;
          continue;
        }
        const targetMeta = context?.mergeTargetMetaByFeedId?.get(feedId);
        const targetTitle =
          targetMeta?.feed_title ||
          action.targetFeedTitle?.trim() ||
          (typeof feedEntry.title === 'string' && feedEntry.title.trim()
            ? feedEntry.title.trim()
            : 'Unknown Feed');
        updatedFeeds.push({
          ...feedEntry,
          feedId: mergeTargetFeedId,
          title: targetTitle,
        });
        continue;
      }
      if (
        action.type === 'delete' ||
        action.type === 'clear' ||
        removeFeedFromCategoryDigest ||
        removeFeedFromUnscopedDigest ||
        (action.type === 'update' && action.enabled === false)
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
    if (mergedSourceCount > 0) {
      for (let i = 0; i < updatedFeeds.length; i += 1) {
        const entry = updatedFeeds[i];
        if (
          entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          (entry as Record<string, unknown>).feedId === mergeTargetFeedId
        ) {
          const targetObj = entry as Record<string, unknown>;
          updatedFeeds[i] = {
            ...targetObj,
            count:
              Math.max(0, Number(targetObj.count || 0)) + mergedSourceCount,
          };
          break;
        }
      }
    }
    nextActiveFeeds = updatedFeeds;
  }

  if (!changed) {
    return { changed: false, empty: false, payload };
  }

  const nextRecord: Record<string, unknown> = {
    ...record,
    ...(nextDigestCategory !== undefined
      ? { category: nextDigestCategory }
      : {}),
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

function resolveReconciledDigestId(
  digest: CachedDigest,
  payload: OfflineJsonValue,
): string {
  const record = asObjectRecord(payload);
  if (!record || record.isHistorical === true) {
    return digest.id;
  }
  const category =
    typeof record.category === 'string' && record.category.trim().length > 0
      ? record.category.trim()
      : '';
  const feedId =
    typeof record.feedId === 'string' && record.feedId.trim().length > 0
      ? record.feedId.trim()
      : '';
  if (category && !feedId) {
    const days = getDigestWindowDays({ id: digest.id, payload }) ?? 7;
    return `briefing-cat-${encodeURIComponent(category)}-${days}`;
  }
  return digest.id;
}

async function reconcileCachedLayoutSummaryForFeedMap(
  scope: string,
  actionsByFeedId: ReadonlyMap<string, ReconcileCachedFeedAction>,
  previousFeedCategories: Map<string, string | null>,
  layoutFeedsById?: Map<string, CachedLayoutFeedItem>,
): Promise<void> {
  const raw = await getMetaValue(layoutSummaryMetaKey(scope));
  if (typeof raw !== 'string' || !raw) return;
  let parsed: Partial<CachedLayoutFeedSummary> | null;
  try {
    parsed = JSON.parse(raw) as Partial<CachedLayoutFeedSummary> | null;
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

  const currentSummary = normalizeLayoutFeedSummary({
    totalFeeds: Number(parsed.totalFeeds ?? 0),
    pausedFeeds: Number(parsed.pausedFeeds ?? 0),
    feedCategories: Array.isArray(parsed.feedCategories)
      ? parsed.feedCategories
      : [],
    feeds: Array.isArray(parsed.feeds) ? parsed.feeds : undefined,
    globalSettings: parsed.globalSettings,
  });

  if (Array.isArray(currentSummary.feeds)) {
    for (const feed of currentSummary.feeds) {
      layoutFeedsById?.set(feed.id, feed);
      if (!previousFeedCategories.has(feed.id)) {
        previousFeedCategories.set(feed.id, feed.category ?? null);
      }
    }
  }

  if (!Array.isArray(currentSummary.feeds)) return;

  let summaryChanged = false;
  const nextFeeds: CachedLayoutFeedItem[] = [];
  for (const feed of currentSummary.feeds) {
    const action = actionsByFeedId.get(feed.id);
    if (!action) {
      nextFeeds.push(feed);
      continue;
    }
    if (action.type === 'delete' || action.type === 'merge') {
      summaryChanged = true;
      continue;
    }
    if (action.type === 'clear') {
      summaryChanged = true;
      nextFeeds.push({
        ...feed,
        unread_count: 0,
        visible_count: Math.max(0, Number(feed.saved_count || 0)),
      });
      continue;
    }
    if (action.type === 'update') {
      const nextEnabled =
        action.enabled === undefined ? feed.enabled : action.enabled ? 1 : 0;
      const nextTitle =
        action.title !== undefined
          ? action.title?.trim() || 'Untitled'
          : feed.title;
      const nextCategory =
        action.category !== undefined
          ? typeof action.category === 'string' &&
            action.category.trim().length > 0
            ? action.category.trim()
            : null
          : feed.category;
      const nextDefaultSort =
        action.defaultSort !== undefined
          ? normalizeOptionalArticleSort(action.defaultSort)
          : feed.default_sort;
      if (
        nextEnabled !== feed.enabled ||
        nextTitle !== feed.title ||
        nextCategory !== feed.category ||
        nextDefaultSort !== feed.default_sort
      ) {
        summaryChanged = true;
      }
      nextFeeds.push({
        ...feed,
        enabled: nextEnabled,
        title: nextTitle,
        category: nextCategory,
        ...(nextDefaultSort !== undefined
          ? { default_sort: nextDefaultSort }
          : {}),
      });
      continue;
    }
    nextFeeds.push(feed);
  }

  if (!summaryChanged) return;

  const totalFeeds = nextFeeds.length;
  const pausedFeeds = nextFeeds.filter(
    (feed) => feed.enabled === false || feed.enabled === 0,
  ).length;
  const feedCategories = Array.from(
    new Set(
      nextFeeds
        .map((feed) =>
          typeof feed.category === 'string' ? feed.category.trim() : '',
        )
        .filter((cat) => cat.length > 0),
    ),
  ).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

  const nextSummary = normalizeLayoutFeedSummary({
    ...currentSummary,
    totalFeeds,
    pausedFeeds,
    feedCategories,
    feeds: nextFeeds,
  });
  await putMetaValue(layoutSummaryMetaKey(scope), JSON.stringify(nextSummary));
}

async function reconcileCachedFeedMap(
  userScope: string,
  actionsByFeedId: ReadonlyMap<string, ReconcileCachedFeedAction>,
): Promise<{ unhiddenGlobally: boolean; unsnoozed: boolean }> {
  if (actionsByFeedId.size === 0) {
    return { unhiddenGlobally: false, unsnoozed: false };
  }

  const generation = clearGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) {
      return { unhiddenGlobally: false, unsnoozed: false };
    }
    const timestamp = now();
    const { hideOnOpen: defaultHideOnOpen } =
      await getOfflineGlobalSettingsInternal(scope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) {
      return { unhiddenGlobally: false, unsnoozed: false };
    }
    let unhiddenGlobally = false;
    let unsnoozed = false;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      getPendingSaveKeys(scope, pending),
      getFailedSaveArticleIds(scope, pending),
      getProtectedOnlineSaveKeys(scope),
      defaultHideOnOpen,
    );
    const updated: CachedArticle[] = [];
    const deletedArticleIds = new Set<string>();
    for (const feedAction of actionsByFeedId.values()) {
      if (feedAction.type === 'delete' && feedAction.articleIds) {
        for (const id of feedAction.articleIds) {
          if (typeof id === 'string' && id.trim()) {
            deletedArticleIds.add(id.trim());
          }
        }
      } else if (feedAction.type === 'merge' && feedAction.deletedArticleIds) {
        for (const id of feedAction.deletedArticleIds) {
          if (typeof id === 'string' && id.trim()) {
            deletedArticleIds.add(id.trim());
          }
        }
      }
    }

    const previousFeedCategories = new Map<string, string | null>();
    const cachedArticleByFeedId = new Map<string, CachedArticle>();
    for (const article of existing) {
      if (!article.feed_id) continue;
      if (!cachedArticleByFeedId.has(article.feed_id)) {
        cachedArticleByFeedId.set(article.feed_id, article);
      }
      const cat =
        typeof article.feed_category === 'string' &&
        article.feed_category.trim().length > 0
          ? article.feed_category.trim()
          : null;
      if (!previousFeedCategories.has(article.feed_id) || cat !== null) {
        previousFeedCategories.set(article.feed_id, cat);
      }
    }

    const layoutFeedsById = new Map<string, CachedLayoutFeedItem>();
    await reconcileCachedLayoutSummaryForFeedMap(
      scope,
      actionsByFeedId,
      previousFeedCategories,
      layoutFeedsById,
    );
    if (generation !== clearGeneration) {
      return { unhiddenGlobally: false, unsnoozed: false };
    }

    const mergeTargetMetaByFeedId = new Map<
      string,
      ResolvedMergeTargetMetadata
    >();
    for (const [sourceFeedId, feedAction] of actionsByFeedId) {
      if (feedAction.type !== 'merge') continue;
      const targetFeedId = feedAction.targetFeedId.trim();
      if (!targetFeedId) continue;
      mergeTargetMetaByFeedId.set(
        sourceFeedId,
        resolveMergeTargetMetadata(
          feedAction,
          cachedArticleByFeedId.get(targetFeedId),
          layoutFeedsById.get(targetFeedId),
        ),
      );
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
        deletedArticleIds.add(article.id);
        continue;
      }
      const resolved = applyPendingIntentFromIndex(
        article,
        activeByArticleId,
        defaultHideOnOpen,
      );
      const isSavedOrProtected =
        resolved.saved === true || protectedSavedKeys.has(article.key);
      const isHistoryItem = matchesOfflineVisibility(resolved, 'history');
      const isRecoveryItem = isCachedRecoveryCandidate(resolved);
      const isHistoryVisible = matchesOfflineVisibility(resolved, 'history');
      if (action.type === 'merge') {
        if (deletedArticleIds.has(article.id)) {
          continue;
        }
        const targetFeedId = action.targetFeedId.trim();
        if (!targetFeedId) {
          updated.push(article);
          continue;
        }
        const targetMeta =
          (article.feed_id
            ? mergeTargetMetaByFeedId.get(article.feed_id)
            : undefined) ??
          resolveMergeTargetMetadata(
            action,
            cachedArticleByFeedId.get(targetFeedId),
            layoutFeedsById.get(targetFeedId),
          );
        const isTargetDisabled =
          targetMeta.feed_enabled === false || targetMeta.feed_enabled === 0;
        const isTargetHiddenGlobally =
          targetMeta.feed_hide_globally === true ||
          targetMeta.feed_hide_globally === 1;
        if (
          (isTargetDisabled || isTargetHiddenGlobally) &&
          !isSavedOrProtected &&
          !isHistoryItem &&
          !isRecoveryItem
        ) {
          continue;
        }
        updated.push(
          makeCachedArticle(
            scope,
            {
              ...resolved,
              feed_id: targetFeedId,
              ...targetMeta,
            },
            article,
            timestamp,
          ),
        );
        continue;
      }
      if (action.type === 'clear') {
        const isReadRetainedRecovery =
          resolved.read === true &&
          resolved.cleared_at == null &&
          (resolved.hidden === true || isRecoveryItem);
        if (isSavedOrProtected || isHistoryVisible || isReadRetainedRecovery) {
          updated.push(
            makeCachedArticle(
              scope,
              isHistoryVisible && !isSavedOrProtected
                ? { ...resolved, history_cached: true }
                : resolved,
              article,
              timestamp,
            ),
          );
        }
        continue;
      }
      if (action.type !== 'update') continue;
      const wasHiddenGlobally =
        article.feed_hide_globally === true || article.feed_hide_globally === 1;
      if (action.hideGlobally === false && wasHiddenGlobally) {
        unhiddenGlobally = true;
      }
      const wasSnoozed = isFeedSnoozed(article.feed_snoozed_until, timestamp);
      const normalizedActionSnoozedUntil =
        action.snoozedUntil === undefined
          ? undefined
          : typeof action.snoozedUntil === 'number' &&
              Number.isFinite(action.snoozedUntil)
            ? action.snoozedUntil
            : null;
      if (normalizedActionSnoozedUntil === null && wasSnoozed) {
        unsnoozed = true;
      }
      const isDisabled =
        action.enabled === false ||
        (action.enabled === undefined &&
          (article.feed_enabled === false || article.feed_enabled === 0));
      const isHiddenGlobally =
        action.hideGlobally === true ||
        (action.hideGlobally === undefined && wasHiddenGlobally);
      // Scoped views still need snoozed articles, including while offline.
      if (
        (isDisabled || isHiddenGlobally) &&
        !isSavedOrProtected &&
        !isHistoryItem &&
        !isRecoveryItem
      ) {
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
            ...(action.hideGlobally !== undefined
              ? { feed_hide_globally: action.hideGlobally }
              : {}),
            ...(normalizedActionSnoozedUntil !== undefined
              ? { feed_snoozed_until: normalizedActionSnoozedUntil }
              : {}),
            ...(action.title !== undefined ? { feed_title: action.title } : {}),
            ...(action.openMode !== undefined
              ? { feed_open_mode: action.openMode }
              : {}),
            ...(action.defaultSort !== undefined
              ? {
                  feed_default_sort: normalizeOptionalArticleSort(
                    action.defaultSort,
                  ),
                }
              : {}),
            ...(action.category !== undefined
              ? { feed_category: action.category || null }
              : {}),
            ...feedAudioPatch(action),
          },
          article,
          timestamp,
        ),
      );
    }

    if (generation !== clearGeneration) {
      return { unhiddenGlobally: false, unsnoozed: false };
    }
    if (deletedArticleIds.size > 0) {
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

    const existingDigests = (
      await getAllRecords<CachedDigest>('digests')
    ).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
    const updatedDigestsByKey = new Map<string, CachedDigest>();
    const deletedDigestKeys = new Set<string>();
    const digestContext = {
      actionsByFeedId,
      previousFeedCategories,
      mergeTargetMetaByFeedId,
      nowMs: timestamp,
    };
    for (const digest of existingDigests) {
      let currentPayload = digest.payload;
      let digestChanged = false;
      let digestEmpty = false;
      for (const [feedId, action] of actionsByFeedId) {
        const reconciled = reconcileDigestPayloadForFeed(
          currentPayload,
          feedId,
          action,
          digestContext,
        );
        if (!reconciled.changed) continue;
        digestChanged = true;
        currentPayload = reconciled.payload;
        if (reconciled.empty) {
          digestEmpty = true;
          break;
        }
      }
      if (!digestChanged) continue;
      if (digestEmpty) {
        deletedDigestKeys.add(digest.key);
        continue;
      }
      const nextId = resolveReconciledDigestId(digest, currentPayload);
      const nextKey = scopedKey(scope, nextId);
      if (nextKey !== digest.key) {
        deletedDigestKeys.add(digest.key);
      }
      updatedDigestsByKey.set(nextKey, {
        ...digest,
        id: nextId,
        key: nextKey,
        payload: currentPayload,
        updatedAt: digest.updatedAt,
      });
    }
    if (updatedDigestsByKey.size > 0) {
      const survivingBySlot = new Map<string, CachedDigest>();
      const candidatePool: CachedDigest[] = [
        ...existingDigests.filter(
          (item) =>
            !deletedDigestKeys.has(item.key) &&
            !updatedDigestsByKey.has(item.key),
        ),
        ...updatedDigestsByKey.values(),
      ];
      for (const candidate of candidatePool) {
        const slotKey = getDigestSlotKey(candidate);
        if (!slotKey) continue;
        const prev = survivingBySlot.get(slotKey);
        if (!prev) {
          survivingBySlot.set(slotKey, candidate);
          continue;
        }
        const candidateAuth = isAuthoritativeDigestRecord(candidate);
        const prevAuth = isAuthoritativeDigestRecord(prev);
        const candidateWins =
          candidateAuth !== prevAuth
            ? candidateAuth
            : (candidate.generatedAt ?? 0) >= (prev.generatedAt ?? 0);
        const loser = candidateWins ? prev : candidate;
        deletedDigestKeys.add(loser.key);
        updatedDigestsByKey.delete(loser.key);
        if (candidateWins) {
          survivingBySlot.set(slotKey, candidate);
        }
      }
    }
    for (const key of updatedDigestsByKey.keys()) {
      deletedDigestKeys.delete(key);
    }
    if (updatedDigestsByKey.size > 0 || deletedDigestKeys.size > 0) {
      await replaceRecords(
        'digests',
        [...updatedDigestsByKey.values()],
        [...deletedDigestKeys],
      );
    }
    return { unhiddenGlobally, unsnoozed };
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
  await reconcileCachedFeedMap(userScope, actionsByFeedId);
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
      ...(entry.hideGlobally !== undefined
        ? { hideGlobally: entry.hideGlobally }
        : {}),
      ...(entry.snoozedUntil !== undefined
        ? { snoozedUntil: entry.snoozedUntil }
        : {}),
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.category !== undefined ? { category: entry.category } : {}),
      ...(entry.openMode !== undefined ? { openMode: entry.openMode } : {}),
      ...(entry.defaultSort !== undefined
        ? { defaultSort: entry.defaultSort }
        : {}),
    });
  }
  await reconcileCachedFeedMap(userScope, actionsByFeedId);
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
  unhiddenGlobally?: boolean;
  unsnoozed?: boolean;
  fetchImpl?: typeof fetch;
};

export async function syncOfflineFeedAction(
  userScope: string | null | undefined,
  feedIds: string | ReadonlyArray<string>,
  action: ReconcileCachedFeedAction,
  options: SyncOfflineFeedActionOptions = {},
): Promise<void> {
  const scope = userScope?.trim() || 'admin';
  const ids = typeof feedIds === 'string' ? [feedIds] : feedIds;
  const actionsByFeedId = new Map<string, ReconcileCachedFeedAction>();
  for (const rawId of ids) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (id.length > 0) {
      actionsByFeedId.set(id, action);
    }
  }
  const result = await reconcileCachedFeedMap(scope, actionsByFeedId);
  if (
    action.type === 'update' &&
    action.enabled === true &&
    (options.resumed ||
      options.unhiddenGlobally ||
      options.unsnoozed ||
      (action.hideGlobally === false && result.unhiddenGlobally) ||
      (action.snoozedUntil === null && result.unsnoozed))
  ) {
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

export interface RefreshOfflineArticleBodiesOptions {
  prefetchHeroImages?: boolean;
}

const bodyRefreshTails = new Map<string, Promise<unknown>>();

/**
 * Refresh bounded private article bodies from an authenticated, no-store API.
 * Calls for one account run in turn: an overlapping caller then sends the ETag
 * stored by the previous one instead of downloading the same snapshot again.
 */
export function refreshOfflineArticleBodies(
  userScope: string,
  fetchImpl: typeof fetch = fetch,
  options: RefreshOfflineArticleBodiesOptions = {},
): Promise<boolean> {
  const scope = userScope.trim();
  const generation = clearGeneration;
  const run = () =>
    fetchAndCacheArticleBodies(userScope, fetchImpl, options, generation);
  const previous = bodyRefreshTails.get(scope);
  const next = previous ? previous.then(run, run) : run();
  bodyRefreshTails.set(scope, next);
  const release = () => {
    if (bodyRefreshTails.get(scope) === next) bodyRefreshTails.delete(scope);
  };
  void next.then(release, release);
  return next;
}

async function fetchAndCacheArticleBodies(
  userScope: string,
  fetchImpl: typeof fetch,
  options: RefreshOfflineArticleBodiesOptions,
  generation: number,
): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }

  const normalizedScope = normalizeOfflineScope(userScope);
  if (
    generation !== clearGeneration ||
    inFlightClears > 0 ||
    (inFlightActivations > 0 &&
      latestRequestedScope !== null &&
      latestRequestedScope !== normalizedScope)
  ) {
    return false;
  }

  const anchorKey = `server-state-anchor:${normalizedScope}`;
  const etagKey = snapshotEtagKey(normalizedScope);
  const { meta, commit } = await serialize(async () => ({
    meta: await getMetaValues([ACTIVE_SCOPE_KEY, anchorKey, etagKey]),
    commit: latestSnapshotCommit,
  }));
  const storedAnchor = normalizeMetaString(meta.get(anchorKey));
  const storedEtag = normalizeMetaString(meta.get(etagKey));
  const conditionalEtag =
    storedEtag &&
    meta.get(ACTIVE_SCOPE_KEY) === normalizedScope &&
    (await getScopedArticles(normalizedScope)).length > 0
      ? storedEtag
      : null;
  if (generation !== clearGeneration) return false;

  const response = await fetchImpl('/api/offline/articles', {
    credentials: 'include',
    cache: 'no-store',
    headers: {
      ...(storedAnchor ? { 'X-Offline-State-Anchor': storedAnchor } : {}),
      ...(conditionalEtag ? { 'If-None-Match': conditionalEtag } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (generation !== clearGeneration) return false;
  if (response.status === 304) {
    const notModified =
      conditionalEtag !== null &&
      commit === latestSnapshotCommit &&
      inFlightClears === 0 &&
      (inFlightActivations === 0 || latestRequestedScope === normalizedScope);
    if (!notModified) return false;
    if (options.prefetchHeroImages !== false) {
      // A 304 still leaves the committed snapshot in place, so warm any
      // heroes it holds that are not cached yet (e.g. stranded by the 30s
      // batch deadline or committed by Background Sync with prefetch off).
      // The scheduler skips already-cached images and stays single-flight.
      const cachedArticles = await getScopedArticles(normalizedScope);
      if (
        generation !== clearGeneration ||
        commit !== latestSnapshotCommit ||
        inFlightClears > 0 ||
        (inFlightActivations > 0 && latestRequestedScope !== normalizedScope)
      ) {
        return false;
      }
      void scheduleHeroImagePrefetch(
        cachedArticles.filter((article) => article.saved === true),
        cachedArticles.filter(
          (article) =>
            article.saved !== true &&
            article.history_cached !== true &&
            !isCachedRecoveryCandidate(article),
        ),
        generation,
        fetchImpl,
      );
    } else {
      scheduledHeroImagePrefetchPromise = null;
    }
    return true;
  }
  if (!response.ok) return false;

  const payload: unknown = await response.json();
  if (generation !== clearGeneration) return false;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const snapshot = payload as {
    articles?: unknown;
    savedArticles?: unknown;
    savedArticleIds?: unknown;
    historyArticles?: unknown;
    serverRevision?: unknown;
    recoveryArticles?: unknown;
    offlineFallback?: unknown;
    sessionId?: unknown;
    snapshotAt?: unknown;
    serverStateAt?: unknown;
    stateLineageId?: unknown;
    stateHistoryAnchor?: unknown;
    stateAnchorPresent?: unknown;
    digests?: unknown;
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
  const serverRevision =
    typeof snapshot.serverRevision === 'number' &&
    Number.isSafeInteger(snapshot.serverRevision) &&
    snapshot.serverRevision >= 0
      ? snapshot.serverRevision
      : undefined;

  const scopeAfterFetch = await resolveWritableScope(
    normalizedScope,
    generation,
  );
  if (!scopeAfterFetch || generation !== clearGeneration) return false;

  const unreadArticles = snapshot.articles.filter(isOfflineArticle);
  const savedArticles = snapshot.savedArticles.filter(isOfflineArticle);
  const savedArticleIds = Array.isArray(snapshot.savedArticleIds)
    ? snapshot.savedArticleIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
    : undefined;
  const historyArticles = Array.isArray(snapshot.historyArticles)
    ? snapshot.historyArticles.filter(isOfflineArticle)
    : [];
  const recoveryArticles = Array.isArray(snapshot.recoveryArticles)
    ? snapshot.recoveryArticles.filter(isOfflineArticle)
    : undefined;

  const existingScoped = await getScopedArticles(normalizedScope);
  if (generation !== clearGeneration) return false;
  const existingById = new Map(existingScoped.map((item) => [item.id, item]));

  const snapshotIds = new Set<string>();
  const reconcileIds: string[] = [];
  const reconcileSeen = new Set<string>();
  const pushReconcileId = (id: string) => {
    if (!id || reconcileSeen.has(id)) return;
    reconcileSeen.add(id);
    reconcileIds.push(id);
  };

  for (const list of [
    unreadArticles,
    savedArticles,
    historyArticles,
    recoveryArticles ?? [],
  ]) {
    for (const item of list) {
      snapshotIds.add(item.id);
      if (item.body_origin === 'crawled' && !item.content) {
        const cached = existingById.get(item.id);
        const hasCachedCrawledBody =
          cached?.body_origin === 'crawled' &&
          typeof cached.content === 'string' &&
          cached.content.length > 0;
        if (!hasCachedCrawledBody) {
          pushReconcileId(item.id);
        }
      }
    }
  }

  const missingReadCandidates = existingScoped
    .filter(
      (item) =>
        !snapshotIds.has(item.id) &&
        item.read === true &&
        item.saved !== true &&
        item.cleared_at == null &&
        item.feed_enabled !== false &&
        !isCachedRecoveryCandidate(item) &&
        item.body_origin !== 'crawled',
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 50);
  for (const item of missingReadCandidates) {
    pushReconcileId(item.id);
  }

  const reconciledReadArticles: OfflineArticle[] = [];
  if (reconcileIds.length > 0) {
    const byId = new Map<string, OfflineArticle>();
    const batchSize = 50;
    for (let offset = 0; offset < reconcileIds.length; offset += batchSize) {
      if (generation !== clearGeneration) return false;
      const batchIds = reconcileIds.slice(offset, offset + batchSize);
      try {
        const postRes = await fetchImpl('/api/offline/articles', {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            'X-Offline-Protocol': OFFLINE_CACHE_VERSION,
            ...(storedAnchor ? { 'X-Offline-State-Anchor': storedAnchor } : {}),
          },
          body: JSON.stringify({ ids: batchIds }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!postRes.ok) continue;
        const postPayload: unknown = await postRes.json();
        if (
          postPayload &&
          typeof postPayload === 'object' &&
          !Array.isArray(postPayload) &&
          !('savedArticles' in postPayload) &&
          Array.isArray((postPayload as { articles?: unknown }).articles)
        ) {
          for (const entry of (postPayload as { articles: unknown[] })
            .articles) {
            if (isOfflineArticle(entry) && reconcileSeen.has(entry.id)) {
              byId.set(entry.id, entry);
            }
          }
        }
      } catch {
        // Targeted POST reconciliation is best-effort; keep bulk GET snapshot.
      }
    }

    if (byId.size > 0) {
      const backfillList = (list: OfflineArticle[]) =>
        list.map((item) => {
          const found = byId.get(item.id);
          if (found && typeof found.content === 'string' && found.content) {
            return {
              ...item,
              content: found.content,
              body_origin: found.body_origin ?? item.body_origin,
              ...(found.image_url && !item.image_url
                ? { image_url: found.image_url }
                : {}),
            };
          }
          return item;
        });
      unreadArticles.splice(
        0,
        unreadArticles.length,
        ...backfillList(unreadArticles),
      );
      savedArticles.splice(
        0,
        savedArticles.length,
        ...backfillList(savedArticles),
      );
      historyArticles.splice(
        0,
        historyArticles.length,
        ...backfillList(historyArticles),
      );
      if (recoveryArticles) {
        recoveryArticles.splice(
          0,
          recoveryArticles.length,
          ...backfillList(recoveryArticles),
        );
      }
      for (const item of missingReadCandidates) {
        const found = byId.get(item.id);
        if (
          found &&
          found.cleared_at == null &&
          found.feed_enabled !== false &&
          found.feed_enabled !== 0
        ) {
          reconciledReadArticles.push(found);
        }
      }
    }
  }

  if (generation !== clearGeneration) return false;
  await cacheOfflineSnapshot(
    normalizedScope,
    {
      articles: [...unreadArticles, ...reconciledReadArticles],
      savedArticles,
      ...(savedArticleIds !== undefined ? { savedArticleIds } : {}),
      historyArticles,
      serverRevision,
      digests: Array.isArray(snapshot.digests)
        ? snapshot.digests.filter(isOfflineDigest)
        : [],
      ...(recoveryArticles ? { recoveryArticles } : {}),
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
      ...(typeof snapshot.stateLineageId === 'string' ||
      snapshot.stateLineageId === null
        ? { stateLineageId: snapshot.stateLineageId }
        : {}),
      ...('stateHistoryAnchor' in snapshot &&
      (typeof snapshot.stateHistoryAnchor === 'string' ||
        snapshot.stateHistoryAnchor === null)
        ? { stateHistoryAnchor: snapshot.stateHistoryAnchor }
        : {}),
      ...(typeof snapshot.stateAnchorPresent === 'boolean'
        ? { stateAnchorPresent: snapshot.stateAnchorPresent }
        : {}),
    },
    {},
    generation,
    reconcileIds.length === 0
      ? (response.headers.get('etag') ?? undefined)
      : undefined,
  );
  if (generation !== clearGeneration) return false;

  if (options.prefetchHeroImages !== false) {
    void scheduleHeroImagePrefetch(
      savedArticles,
      unreadArticles,
      generation,
      fetchImpl,
    );
  } else {
    scheduledHeroImagePrefetchPromise = null;
  }

  return true;
}

function scheduleHeroImagePrefetch(
  savedArticles: readonly OfflineArticle[],
  unreadArticles: readonly OfflineArticle[],
  generation: number,
  fetchImpl: typeof fetch,
): Promise<void> | null {
  if (
    generation !== clearGeneration ||
    inFlightClears > 0 ||
    typeof caches === 'undefined' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    scheduledHeroImagePrefetchPromise = null;
    return null;
  }

  abortActiveHeroImagePrefetches();
  const runToken = heroImagePrefetchRunToken;
  const previousRun = activeHeroImagePrefetchPromise;

  const nextRun = previousRun
    .catch(() => undefined)
    .then(async () => {
      if (
        runToken !== heroImagePrefetchRunToken ||
        generation !== clearGeneration ||
        inFlightClears > 0 ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        return;
      }
      await prefetchOfflineHeroImages(
        savedArticles,
        unreadArticles,
        generation,
        runToken,
        fetchImpl,
      );
    })
    .catch(() => undefined);

  activeHeroImagePrefetchPromise = nextRun;
  scheduledHeroImagePrefetchPromise = nextRun;
  return nextRun;
}

function racePromiseWithAbortSignal<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let operationPromise: Promise<T>;
    try {
      operationPromise = operation();
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    operationPromise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function fetchWithAbortSignal(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  return racePromiseWithAbortSignal(() => fetchImpl(url, init), signal);
}

function collectPrefetchHeroImageUrls(
  savedArticles: readonly OfflineArticle[],
  unreadArticles: readonly OfflineArticle[],
  maxCount: number = OFFLINE_ARTICLE_IMAGE_MAX_ENTRIES,
): string[] {
  const currentOrigin =
    (globalThis as { location?: { origin?: string } }).location?.origin ?? '';
  const urls: string[] = [];
  const seen = new Set<string>();

  for (const list of [savedArticles, unreadArticles]) {
    for (const article of list) {
      if (urls.length >= maxCount) return urls;
      if (typeof article.image_url !== 'string') continue;
      const trimmed = article.image_url.trim();
      if (!trimmed) continue;
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        continue;
      }
      if (currentOrigin && parsed.origin === currentOrigin) {
        continue;
      }
      if (seen.has(parsed.href)) continue;
      seen.add(parsed.href);
      urls.push(parsed.href);
    }
  }

  return urls;
}

async function prefetchOfflineHeroImages(
  savedArticles: readonly OfflineArticle[],
  unreadArticles: readonly OfflineArticle[],
  generation: number,
  runToken: number,
  fetchImpl: typeof fetch,
): Promise<void> {
  const batchDeadlineAt = now() + HERO_IMAGE_PREFETCH_BATCH_DEADLINE_MS;
  const isPrefetchActive = (): boolean =>
    runToken === heroImagePrefetchRunToken &&
    generation === clearGeneration &&
    inFlightClears === 0 &&
    (typeof navigator === 'undefined' || navigator.onLine !== false);
  const hasBatchTimeRemaining = (): boolean => now() < batchDeadlineAt;

  if (
    !isPrefetchActive() ||
    !hasBatchTimeRemaining() ||
    typeof caches === 'undefined'
  ) {
    return;
  }

  const candidateUrls = collectPrefetchHeroImageUrls(
    savedArticles,
    unreadArticles,
    OFFLINE_ARTICLE_IMAGE_MAX_ENTRIES,
  );
  if (candidateUrls.length === 0) return;

  let cache: Cache;
  try {
    cache = await caches.open(OFFLINE_ARTICLE_IMAGE_CACHE_NAME);
  } catch {
    return;
  }
  if (!isPrefetchActive() || !hasBatchTimeRemaining()) return;

  const existingUrls = new Set<string>();
  let hasExistingKeyIndex = false;
  if (typeof cache.keys === 'function') {
    try {
      const existingRequests = await cache.keys();
      for (const req of existingRequests) {
        if (typeof req?.url === 'string' && req.url) {
          existingUrls.add(req.url);
        }
      }
      hasExistingKeyIndex = true;
    } catch {
      hasExistingKeyIndex = false;
    }
  }
  if (!isPrefetchActive() || !hasBatchTimeRemaining()) return;

  const pendingUrls: string[] = [];
  for (const url of candidateUrls) {
    if (!isPrefetchActive() || !hasBatchTimeRemaining()) return;
    if (hasExistingKeyIndex) {
      if (existingUrls.has(url)) continue;
    } else if (typeof cache.match === 'function') {
      try {
        const matched = await cache.match(url);
        if (matched) continue;
      } catch {
        // Proceed with fetch if cache.match fails.
      }
    }
    pendingUrls.push(url);
  }

  if (pendingUrls.length === 0) return;

  let nextIndex = 0;
  let quotaExceeded = false;

  const fetchSingleImage = async (url: string): Promise<void> => {
    if (!isPrefetchActive() || quotaExceeded) {
      return;
    }
    const remainingBatchMs = batchDeadlineAt - now();
    if (remainingBatchMs <= 0) {
      return;
    }
    const controller = new AbortController();
    activeHeroImagePrefetchControllers.add(controller);
    let timedOut = false;
    const timeoutId = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      Math.min(HERO_IMAGE_PREFETCH_TIMEOUT_MS, remainingBatchMs),
    );

    let response: Response | null;
    try {
      try {
        response = await fetchWithAbortSignal(
          fetchImpl,
          url,
          {
            mode: 'cors',
            credentials: 'omit',
            signal: controller.signal,
          },
          controller.signal,
        );
      } catch {
        if (
          timedOut ||
          controller.signal.aborted ||
          !isPrefetchActive() ||
          !hasBatchTimeRemaining()
        ) {
          return;
        }
        try {
          response = await fetchWithAbortSignal(
            fetchImpl,
            url,
            {
              mode: 'no-cors',
              credentials: 'omit',
              signal: controller.signal,
            },
            controller.signal,
          );
        } catch {
          return;
        }
      }

      if (!response || !isPrefetchActive() || quotaExceeded) {
        return;
      }

      const isCacheable = response.type === 'opaque' || response.ok;
      if (!isCacheable) return;
      const cacheableResponse = response;

      try {
        await racePromiseWithAbortSignal(
          () => cache.put(url, cacheableResponse),
          controller.signal,
        );
      } catch (error) {
        if (isQuotaExceededError(error)) {
          quotaExceeded = true;
        }
      }
    } finally {
      clearTimeout(timeoutId);
      activeHeroImagePrefetchControllers.delete(controller);
    }
  };

  const workerCount = Math.min(
    HERO_IMAGE_PREFETCH_CONCURRENCY,
    pendingUrls.length,
  );
  const workers = Array.from({ length: workerCount }, async () => {
    while (
      nextIndex < pendingUrls.length &&
      !quotaExceeded &&
      isPrefetchActive() &&
      hasBatchTimeRemaining()
    ) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      const url = pendingUrls[currentIndex];
      if (!url) break;
      await fetchSingleImage(url);
    }
  });

  await Promise.all(workers);
}

async function getCachedHeroImageCount(): Promise<number | null> {
  if (typeof caches === 'undefined') return null;
  try {
    if (typeof caches.keys === 'function') {
      const cacheNames = await caches.keys();
      if (!cacheNames.includes(OFFLINE_ARTICLE_IMAGE_CACHE_NAME)) {
        return 0;
      }
    }
    const cache = await caches.open(OFFLINE_ARTICLE_IMAGE_CACHE_NAME);
    const keys = await cache.keys();
    return keys.length;
  } catch {
    return null;
  }
}

async function getBrowserStorageEstimate(): Promise<OfflineStorageEstimate | null> {
  const storageManager =
    typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!storageManager || typeof storageManager.estimate !== 'function') {
    return null;
  }
  try {
    const estimate = await storageManager.estimate();
    const usageBytes =
      typeof estimate?.usage === 'number' &&
      Number.isFinite(estimate.usage) &&
      estimate.usage >= 0
        ? estimate.usage
        : null;
    const quotaBytes =
      typeof estimate?.quota === 'number' &&
      Number.isFinite(estimate.quota) &&
      estimate.quota >= 0
        ? estimate.quota
        : null;
    if (usageBytes === null && quotaBytes === null) {
      return null;
    }
    return { usageBytes, quotaBytes };
  } catch {
    return null;
  }
}

export async function getOfflineStorageSummary(
  userScope: string,
): Promise<OfflineStorageSummary> {
  const scope = normalizeOfflineScope(userScope);
  const [
    scopedArticles,
    allDigests,
    allMutations,
    rawLastSnapshotAt,
    imageCount,
    storageEstimate,
  ] = await Promise.all([
    getScopedArticles(scope),
    getAllRecords<CachedDigest>('digests'),
    getAllRecords<OfflineMutation>('outbox'),
    getMetaValue(`last-snapshot-at:${scope}`).catch(() => undefined),
    getCachedHeroImageCount(),
    getBrowserStorageEstimate(),
  ]);

  const currentTime = now();
  const unreadArticleCount = scopedArticles.filter(
    (article) =>
      article.read !== true &&
      article.hidden !== true &&
      article.cleared_at == null &&
      article.feed_enabled !== false &&
      article.feed_enabled !== 0 &&
      article.feed_hide_globally !== true &&
      article.feed_hide_globally !== 1 &&
      !isArticleSnoozed(article.snoozed_until, currentTime) &&
      !isFeedSnoozed(article.feed_snoozed_until, currentTime),
  ).length;
  const savedArticleCount = scopedArticles.filter(
    (article) => article.saved === true,
  ).length;
  const digestCount = allDigests.filter(
    (digest) =>
      digest.scope === scope && digest.cacheVersion === OFFLINE_CACHE_VERSION,
  ).length;
  const pendingOutboxCount = allMutations.filter(
    (mutation) =>
      mutation.scope === scope &&
      (mutation.state === 'pending' || mutation.state === 'processing'),
  ).length;
  const lastSnapshotAt =
    typeof rawLastSnapshotAt === 'number' &&
    Number.isFinite(rawLastSnapshotAt) &&
    rawLastSnapshotAt > 0
      ? rawLastSnapshotAt
      : null;

  return {
    articleCount: scopedArticles.length,
    unreadArticleCount,
    savedArticleCount,
    digestCount,
    imageCount,
    lastSnapshotAt,
    pendingOutboxCount,
    storageEstimate,
    limits: {
      articles: DEFAULT_OFFLINE_LIMITS.articles,
      savedArticles: DEFAULT_OFFLINE_LIMITS.savedArticles,
      digests: DEFAULT_OFFLINE_LIMITS.digests,
      images: OFFLINE_ARTICLE_IMAGE_MAX_ENTRIES,
      articleBodyBytes: DEFAULT_OFFLINE_LIMITS.articleBodyBytes,
    },
  };
}

/**
 * Clear downloaded offline articles, digests, snapshot metadata, and cached
 * article images for a signed-in user scope without signing out, deleting
 * pending outbox mutations, or resetting reader web storage preferences.
 */
export async function clearOfflineCache(userScope: string): Promise<void> {
  const scope = normalizeOfflineScope(userScope);
  cancelScheduledOfflineArticleBodyRefresh();
  clearGeneration += 1;
  abortActiveHeroImagePrefetches();
  inFlightClears += 1;
  try {
    await serialize(async () => {
      let cleanupError: unknown;

      try {
        const [allArticles, allDigests] = await Promise.all([
          getAllRecords<CachedArticle>('articles'),
          getAllRecords<CachedDigest>('digests'),
        ]);
        const articleDeleteKeys = allArticles
          .filter((article) => article.scope === scope)
          .map((article) => article.key);
        const digestDeleteKeys = allDigests
          .filter((digest) => digest.scope === scope)
          .map((digest) => digest.key);

        if (articleDeleteKeys.length > 0) {
          await replaceRecords('articles', [], articleDeleteKeys);
        }
        if (digestDeleteKeys.length > 0) {
          await replaceRecords('digests', [], digestDeleteKeys);
        }
      } catch (error) {
        cleanupError ??= error;
      }

      try {
        await putMetaValue(`last-snapshot-at:${scope}`, 0);
        await putMetaValue(`last-saved-snapshot-at:${scope}`, 0);
        await putMetaValue(layoutSummaryMetaKey(scope), '');
      } catch (error) {
        cleanupError ??= error;
      }

      try {
        await clearPrivateCacheStorage();
      } catch (error) {
        cleanupError ??= error;
      }

      postClearPrivateDataToWorker();
      notifyOfflineArticlesChanged();

      if (cleanupError !== undefined) {
        throw cleanupError;
      }
    });
  } finally {
    inFlightClears -= 1;
  }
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

export async function reconcileReplayedOfflineMutations(
  userScope: string,
  replayed: ReadonlyArray<{
    articleId: string;
    type: OfflineMutationType;
    after?: OfflineReplayedAfterState;
  }>,
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (
    replayed.length === 0 ||
    expectedGeneration !== clearGeneration ||
    inFlightClears > 0
  ) {
    return;
  }
  const generation = expectedGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const articles = await getScopedArticles(scope);
    if (articles.length === 0 || generation !== clearGeneration) return;
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const { hideOnOpen: defaultHideOnOpen } =
      await getOfflineGlobalSettingsInternal(scope);
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();

    for (const { articleId, type, after } of replayed) {
      const original = byId.get(articleId);
      const current = changed.get(articleId) ?? original;
      if (!current || !original) continue;
      const hasPendingBoost = hasActiveBoostMutation(
        articleId,
        activeByArticleId,
      );

      if (!after) {
        if (!hasPendingBoost && current.preBoostState) {
          const updated = makeCachedArticle(
            scope,
            { ...current, preBoostState: null },
            original,
          );
          if (updated === original) {
            changed.delete(articleId);
          } else {
            changed.set(articleId, updated);
          }
        }
        continue;
      }

      const isThumbsDown = Boolean(after.thumbsDown);
      const isRejected =
        typeof after.rejected === 'boolean' ? after.rejected : isThumbsDown;
      const isHidden = Boolean(after.hidden);
      const isUnhidden = !isHidden && !isThumbsDown && !isRejected;

      let resolvedHideOnOpen: boolean | undefined;
      let resolvedHideReason: OfflineHideReason | null | undefined;
      if (isUnhidden) {
        resolvedHideOnOpen =
          current.hide_on_open !== undefined ? false : undefined;
        resolvedHideReason =
          current.hide_reason !== undefined ? null : undefined;
      } else if (isThumbsDown || isRejected) {
        resolvedHideOnOpen = false;
        resolvedHideReason = 'rejected';
      } else if (type === 'open') {
        resolvedHideOnOpen = true;
        resolvedHideReason = 'hide_on_open';
      } else if (type === 'hide') {
        resolvedHideOnOpen = false;
        resolvedHideReason = 'manual_hide';
      } else if (
        isValidOfflineHideReason(current.hide_reason) &&
        current.hide_reason !== 'rejected'
      ) {
        resolvedHideOnOpen = current.hide_on_open ?? undefined;
        resolvedHideReason = current.hide_reason;
      } else if (
        isValidOfflineHideReason(current.preBoostState?.hide_reason) &&
        current.preBoostState.hide_reason !== 'rejected'
      ) {
        resolvedHideOnOpen = Boolean(current.preBoostState.hide_on_open);
        resolvedHideReason = current.preBoostState.hide_reason;
      } else if (current.hide_on_open === true) {
        resolvedHideOnOpen = true;
        resolvedHideReason = 'hide_on_open';
      } else {
        resolvedHideOnOpen = false;
        resolvedHideReason = 'manual_hide';
      }

      const serverReconciled: OfflineArticle = {
        ...current,
        read: Boolean(after.read),
        ...(after.read
          ? {
              read_at:
                typeof after.readAt === 'number'
                  ? after.readAt
                  : (current.read_at ?? null),
            }
          : current.read_at !== undefined || after.readAt !== undefined
            ? { read_at: null }
            : {}),
        saved: Boolean(after.saved),
        ...(after.saved
          ? typeof after.savedAt === 'number'
            ? { saved_at: after.savedAt }
            : {}
          : current.saved_at !== undefined || after.savedAt !== undefined
            ? { saved_at: null }
            : {}),
        hidden: isHidden,
        thumbs_up: Boolean(after.thumbsUp),
        ...(typeof after.boosted === 'boolean'
          ? { boosted: after.boosted }
          : {}),
        thumbs_down: isThumbsDown,
        ...(current.rejected !== undefined ||
        after.rejected !== undefined ||
        isThumbsDown
          ? { rejected: isRejected }
          : {}),
        ...(resolvedHideOnOpen !== undefined
          ? { hide_on_open: resolvedHideOnOpen }
          : {}),
        ...(resolvedHideReason !== undefined
          ? { hide_reason: resolvedHideReason }
          : {}),
      };

      const withLocalIntent = applyPendingIntentFromIndex(
        serverReconciled,
        activeByArticleId,
        defaultHideOnOpen,
      );
      const shouldSetHistoryCached =
        withLocalIntent.history_cached !== undefined ||
        Boolean(withLocalIntent.read);
      const updated = makeCachedArticle(
        scope,
        {
          ...withLocalIntent,
          ...(shouldSetHistoryCached
            ? {
                history_cached:
                  !withLocalIntent.saved &&
                  matchesOfflineVisibility(withLocalIntent, 'history'),
              }
            : {}),
          ...(!withLocalIntent.saved || (type === 'save' && after.saved)
            ? { local_only: false }
            : {}),
          ...(!withLocalIntent.saved &&
          current.syncedServerStateAt !== undefined
            ? { syncedServerStateAt: null }
            : {}),
          preBoostState: hasPendingBoost
            ? (current.preBoostState ?? capturePreBoostState(serverReconciled))
            : null,
        },
        original,
      );
      if (updated === original) {
        changed.delete(articleId);
      } else {
        changed.set(articleId, updated);
      }
    }

    if (changed.size === 0 || generation !== clearGeneration) return;
    await putRecords('articles', [...changed.values()]);
    notifyOfflineArticlesChanged();
  });
}

export async function revertLocalOnlyDismissedMutationsOnCachedArticles(
  userScope: string,
  input: {
    dismissedSaveArticleIds: ReadonlyArray<string>;
    dismissedBoostArticleIds: ReadonlyArray<string>;
  },
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (
    (input.dismissedSaveArticleIds.length === 0 &&
      input.dismissedBoostArticleIds.length === 0) ||
    expectedGeneration !== clearGeneration ||
    inFlightClears > 0
  ) {
    return;
  }
  const generation = expectedGeneration;
  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;
    const articles = await getScopedArticles(scope);
    if (articles.length === 0 || generation !== clearGeneration) return;
    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();

    for (const articleId of input.dismissedSaveArticleIds) {
      const original = byId.get(articleId);
      const current = changed.get(articleId) ?? original;
      if (
        !current ||
        !original ||
        current.local_only !== true ||
        current.syncedServerStateAt != null
      ) {
        continue;
      }
      clearSettledOnlineSave(scope, articleId);
      const applied = applyMutationToArticle(current, 'unsave');
      const updated = makeCachedArticle(
        scope,
        {
          ...applied,
          local_only: false,
          ...(current.syncedServerStateAt !== undefined
            ? { syncedServerStateAt: null }
            : {}),
        },
        original,
      );
      if (updated === original) {
        changed.delete(articleId);
      } else {
        changed.set(articleId, updated);
      }
    }

    for (const articleId of input.dismissedBoostArticleIds) {
      const original = byId.get(articleId);
      const current = changed.get(articleId) ?? original;
      if (!current || !original) continue;
      const rawApplied = applyMutationToArticle(current, 'unthumbs_up');
      const applied = current.preBoostState
        ? restorePreBoostVisibility(rawApplied, current.preBoostState)
        : rawApplied;
      const updated = makeCachedArticle(
        scope,
        {
          ...applied,
          preBoostState: null,
        },
        original,
      );
      if (updated === original) {
        changed.delete(articleId);
      } else {
        changed.set(articleId, updated);
      }
    }

    if (changed.size === 0 || generation !== clearGeneration) return;
    await putRecords('articles', [...changed.values()]);
    notifyOfflineArticlesChanged();
  });
}

export async function reconcileDismissedArticlesFromServer(
  userScope: string,
  articleIds: ReadonlyArray<string>,
  options: { fetchImpl?: typeof fetch; expectedGeneration?: number } = {},
): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const generation = options.expectedGeneration ?? clearGeneration;
  if (generation !== clearGeneration || inFlightClears > 0) {
    return false;
  }
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of articleIds) {
    const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
  }
  if (uniqueIds.length === 0) return false;

  const normalizedScope = await resolveWritableScopeInternal(
    userScope,
    generation,
  );
  if (!normalizedScope || generation !== clearGeneration) return false;
  const storedAnchor = await getServerStateAnchor(normalizedScope);
  if (generation !== clearGeneration) return false;

  const fetchImpl = options.fetchImpl ?? fetch;
  const returnedById = new Map<string, OfflineArticle>();
  const reconciledBatchIds = new Set<string>();
  let latestServerRevision: number | undefined;
  let latestServerStateAt: number | undefined;
  const batchSize = 50;

  for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
    if (generation !== clearGeneration) return false;
    const batchIds = uniqueIds.slice(offset, offset + batchSize);
    try {
      const postRes = await fetchImpl('/api/offline/articles', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-Offline-Protocol': OFFLINE_CACHE_VERSION,
          ...(storedAnchor ? { 'X-Offline-State-Anchor': storedAnchor } : {}),
        },
        body: JSON.stringify({ ids: batchIds }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!postRes.ok) continue;
      const postPayload: unknown = await postRes.json();
      if (
        postPayload &&
        typeof postPayload === 'object' &&
        !Array.isArray(postPayload) &&
        !('savedArticles' in postPayload) &&
        Array.isArray((postPayload as { articles?: unknown }).articles)
      ) {
        const typedPayload = postPayload as {
          articles: unknown[];
          serverRevision?: unknown;
          serverStateAt?: unknown;
        };
        if (
          typeof typedPayload.serverRevision === 'number' &&
          Number.isSafeInteger(typedPayload.serverRevision) &&
          typedPayload.serverRevision >= 0
        ) {
          latestServerRevision =
            latestServerRevision !== undefined
              ? Math.max(latestServerRevision, typedPayload.serverRevision)
              : typedPayload.serverRevision;
        }
        if (
          typeof typedPayload.serverStateAt === 'number' &&
          Number.isFinite(typedPayload.serverStateAt) &&
          typedPayload.serverStateAt >= 0
        ) {
          const floored = Math.floor(typedPayload.serverStateAt);
          latestServerStateAt =
            latestServerStateAt !== undefined
              ? Math.max(latestServerStateAt, floored)
              : floored;
        }
        const batchSet = new Set(batchIds);
        for (const id of batchIds) {
          reconciledBatchIds.add(id);
        }
        for (const entry of typedPayload.articles) {
          if (isOfflineArticle(entry) && batchSet.has(entry.id)) {
            returnedById.set(entry.id, entry);
          }
        }
      }
    } catch {
      // Keep cached baseline if targeted reconciliation fails.
    }
  }

  if (reconciledBatchIds.size === 0 || generation !== clearGeneration) {
    return false;
  }

  let applied = false;
  await serialize(async () => {
    const scope = await resolveWritableScopeInternal(
      normalizedScope,
      generation,
    );
    if (!scope || generation !== clearGeneration) return;
    const existing = await getScopedArticles(scope);
    if (generation !== clearGeneration) return;
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const { hideOnOpen: defaultHideOnOpen } =
      await getOfflineGlobalSettingsInternal(scope);
    if (generation !== clearGeneration) return;

    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const existingById = new Map(existing.map((item) => [item.id, item]));
    const upserts: CachedArticle[] = [];
    const deleteKeys: string[] = [];
    const timestamp = Date.now();

    for (const articleId of reconciledBatchIds) {
      const found = returnedById.get(articleId);
      const previous = existingById.get(articleId);
      const hasPendingBoost = hasActiveBoostMutation(
        articleId,
        activeByArticleId,
      );

      if (found) {
        const serverSaved = Boolean(found.saved);
        const syncedStamp = resolveSavedWatermarkStamp(
          serverSaved,
          false,
          previous,
          latestServerStateAt ?? null,
        );
        const mergedBase = mergeArticleWithPrevious(
          found,
          previous,
          {
            local_only: false,
            saved: serverSaved,
            ...(serverSaved ? {} : { saved_at: null }),
            ...(syncedStamp !== undefined
              ? { syncedServerStateAt: syncedStamp }
              : !serverSaved && previous?.syncedServerStateAt !== undefined
                ? { syncedServerStateAt: null }
                : {}),
          },
          { authoritativeCheckpoint: true },
        );
        const withLocalIntent = applyPendingIntentFromIndex(
          mergedBase,
          activeByArticleId,
          defaultHideOnOpen,
        );
        if (serverSaved && withLocalIntent.saved === true) {
          recordSettledOnlineSave(scope, found.id, latestServerRevision);
        } else {
          clearSettledOnlineSave(scope, found.id);
        }
        const shouldSetHistoryCached =
          withLocalIntent.history_cached !== undefined ||
          Boolean(withLocalIntent.read);
        const updated = makeCachedArticle(
          scope,
          {
            ...withLocalIntent,
            ...(shouldSetHistoryCached
              ? {
                  history_cached:
                    !withLocalIntent.saved &&
                    matchesOfflineVisibility(withLocalIntent, 'history'),
                }
              : {}),
            preBoostState: hasPendingBoost
              ? (previous?.preBoostState ?? capturePreBoostState(mergedBase))
              : null,
          },
          previous,
          timestamp,
        );
        if (!previous || updated !== previous) {
          upserts.push(updated);
        }
        continue;
      }

      clearSettledOnlineSave(scope, articleId);
      if (!previous) continue;
      const clearedBase: OfflineArticle = {
        ...previous,
        saved: false,
        saved_at: null,
        local_only: false,
        reading_progress_ratio: null,
        reading_checkpoint_heading_id: null,
        reading_checkpoint_heading_text: null,
        reading_checkpoint_updated_at: null,
        ...(previous.syncedServerStateAt !== undefined
          ? { syncedServerStateAt: null }
          : {}),
      };
      const withLocalIntent = applyPendingIntentFromIndex(
        clearedBase,
        activeByArticleId,
        defaultHideOnOpen,
      );
      if (previous.local_only === true && withLocalIntent.saved !== true) {
        deleteKeys.push(previous.key);
        continue;
      }
      const updated = makeCachedArticle(
        scope,
        {
          ...withLocalIntent,
          preBoostState: hasPendingBoost
            ? (previous.preBoostState ?? capturePreBoostState(clearedBase))
            : null,
        },
        previous,
        timestamp,
      );
      if (updated !== previous) {
        upserts.push(updated);
      }
    }

    if (generation !== clearGeneration) return;
    applied = true;
    if (upserts.length > 0 || deleteKeys.length > 0) {
      await replaceRecords('articles', upserts, deleteKeys);
      notifyOfflineArticlesChanged();
    }
  });

  return applied;
}

export async function applyMutationsToCachedArticles(
  userScope: string,
  mutations: ReadonlyArray<{
    articleId: string;
    type: OfflineMutationType;
    hideOnOpen?: boolean;
    checkpoint?: OfflineReadingCheckpoint;
    fallbackArticle?: OfflineArticle;
    restorePreBoost?: boolean;
    rollbackFailedSave?: boolean;
    previousSaved?: boolean;
    outboxSequence?: number;
  }>,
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
    const outbox = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, outbox);
    const needsDefaultHideOnOpen =
      activeByArticleId.size > 0 ||
      mutations.some(
        (item) => item.type === 'open' && item.hideOnOpen === undefined,
      );
    const defaultHideOnOpen = needsDefaultHideOnOpen
      ? (await getOfflineGlobalSettingsInternal(scope)).hideOnOpen
      : undefined;
    const explicitUnsaveIds = new Set(
      mutations
        .filter((item) => item.type === 'unsave' && !item.rollbackFailedSave)
        .map((item) => item.articleId),
    );
    const hasFailedSaveRollback = mutations.some(
      (item) => item.type === 'unsave' && item.rollbackFailedSave,
    );
    const queuedSaveArticleIds = hasFailedSaveRollback
      ? new Set(
          outbox
            .filter(
              (mutation) =>
                mutation.scope === scope &&
                !explicitUnsaveIds.has(mutation.articleId) &&
                mutation.type === 'save',
            )
            .map((mutation) => mutation.articleId),
        )
      : new Set<string>();
    const protectedOnlineSaveKeys = hasFailedSaveRollback
      ? getProtectedOnlineSaveKeys(scope)
      : null;
    const articles = await getScopedArticles(scope);
    if (generation !== clearGeneration) return;
    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();
    for (const {
      articleId,
      type,
      hideOnOpen,
      checkpoint,
      fallbackArticle,
      restorePreBoost,
      rollbackFailedSave,
      previousSaved,
      outboxSequence,
    } of mutations) {
      const original = byId.get(articleId);
      const current = changed.get(articleId) ?? original;
      if (type === 'unsave' && rollbackFailedSave) {
        const hasQueuedSave = queuedSaveArticleIds.has(articleId);
        const hasProtectedOnlineSave = Boolean(
          protectedOnlineSaveKeys?.has(scopedKey(scope, articleId)),
        );
        const hadPriorSavedState =
          previousSaved === true ||
          hasProtectedOnlineSave ||
          (previousSaved === undefined &&
            Boolean(
              current?.saved &&
              (current.local_only || current.syncedServerStateAt != null),
            ));
        if (hasQueuedSave || hadPriorSavedState) {
          if (current && !current.saved) {
            const restoredSaved = makeCachedArticle(
              scope,
              { ...current, saved: true },
              original,
            );
            if (original && restoredSaved === original) {
              changed.delete(articleId);
            } else {
              changed.set(articleId, restoredSaved);
            }
          }
          continue;
        }
      } else if (type === 'unsave') {
        clearSettledOnlineSave(scope, articleId);
      }
      const base = current
        ? fallbackArticle?.hide_reason !== undefined &&
          (fallbackArticle.hide_reason !== null || !current.hidden)
          ? { ...current, hide_reason: fallbackArticle.hide_reason }
          : current
        : fallbackArticle;
      if (!base) continue;
      const currentMirroredSequence =
        typeof current?.mirroredOutboxSequence === 'number' &&
        Number.isFinite(current.mirroredOutboxSequence)
          ? current.mirroredOutboxSequence
          : 0;
      const validOutboxSequence =
        typeof outboxSequence === 'number' &&
        Number.isFinite(outboxSequence) &&
        outboxSequence > 0
          ? outboxSequence
          : 0;
      const articleActive = activeByArticleId.get(articleId);
      const maxActiveSequence =
        articleActive && articleActive.length > 0
          ? articleActive[articleActive.length - 1].sequence
          : 0;
      const missedEarlier = articleActive
        ? articleActive.filter(
            (mutation) =>
              mutation.sequence > currentMirroredSequence &&
              (validOutboxSequence === 0 ||
                mutation.sequence < validOutboxSequence),
          )
        : [];
      const caughtUpBase =
        missedEarlier.length > 0
          ? applyPendingIntentFromIndex(
              base,
              new Map([[articleId, missedEarlier]]),
              defaultHideOnOpen,
            )
          : base;
      const effectiveHideOnOpen = hideOnOpen ?? defaultHideOnOpen;
      const nextPreBoostState =
        type === 'boost'
          ? (current?.preBoostState ?? capturePreBoostState(caughtUpBase))
          : type === 'unthumbs_up' ||
              type === 'thumbs_up' ||
              type === 'thumbs_down' ||
              type === 'hide' ||
              type === 'unhide' ||
              type === 'restore'
            ? null
            : (current?.preBoostState ?? null);
      const rawApplied = applyMutationToArticle(caughtUpBase, type, {
        ...(effectiveHideOnOpen !== undefined
          ? { hideOnOpen: effectiveHideOnOpen }
          : {}),
        ...(checkpoint ? { checkpoint } : {}),
      });
      const applied =
        type === 'unthumbs_up' && restorePreBoost && current?.preBoostState
          ? restorePreBoostVisibility(rawApplied, current.preBoostState)
          : rawApplied;
      const nextMirroredOutboxSequence = Math.max(
        currentMirroredSequence,
        validOutboxSequence > 0 ? validOutboxSequence : maxActiveSequence,
      );
      const updated = makeCachedArticle(
        scope,
        {
          ...applied,
          preBoostState: nextPreBoostState,
          ...(nextMirroredOutboxSequence > 0
            ? { mirroredOutboxSequence: nextMirroredOutboxSequence }
            : {}),
          ...(type === 'unsave'
            ? {
                local_only: false,
                ...(base.syncedServerStateAt !== undefined
                  ? { syncedServerStateAt: null }
                  : {}),
              }
            : {}),
        },
        original,
      );
      if (original && updated === original) {
        changed.delete(articleId);
      } else {
        changed.set(articleId, updated);
      }
    }
    if (changed.size === 0 || generation !== clearGeneration) return;
    let recordsToWrite = [...changed.values()];
    const protectedTargetKeys = new Set(
      recordsToWrite.map((article) => article.key),
    );
    await withQuotaRecovery(
      () => putRecords('articles', recordsToWrite),
      async (pass) => {
        const eviction = await evictCachedDataForQuotaInternal(scope, pass, {
          protectedArticleKeys: protectedTargetKeys,
        });
        if (!eviction.freed && pass >= MAX_QUOTA_EVICTION_PASSES) {
          let strippedAny = false;
          recordsToWrite = recordsToWrite.map((article) => {
            if (
              article.saved !== true &&
              estimateArticleBodyBytes(article) > 0
            ) {
              strippedAny = true;
              return { ...article, content: null };
            }
            return article;
          });
          return strippedAny;
        }
        return eviction.freed;
      },
    );
    notifyOfflineArticlesChanged();
  });
}

export async function applyMutationToCachedArticle(
  userScope: string,
  articleId: string,
  type: OfflineMutationType,
  optionsOrFallbackOrGeneration?:
    | number
    | {
        hideOnOpen?: boolean;
        checkpoint?: OfflineReadingCheckpoint;
        fallbackArticle?: OfflineArticle;
        restorePreBoost?: boolean;
        rollbackFailedSave?: boolean;
        previousSaved?: boolean;
      }
    | OfflineArticle,
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (typeof optionsOrFallbackOrGeneration === 'number') {
    return applyMutationsToCachedArticles(
      userScope,
      [{ articleId, type }],
      optionsOrFallbackOrGeneration,
    );
  }
  const optionsOrFallback = optionsOrFallbackOrGeneration;
  const isOptionsBag =
    optionsOrFallback !== undefined &&
    ('hideOnOpen' in optionsOrFallback ||
      'checkpoint' in optionsOrFallback ||
      'fallbackArticle' in optionsOrFallback ||
      'restorePreBoost' in optionsOrFallback ||
      'rollbackFailedSave' in optionsOrFallback ||
      'previousSaved' in optionsOrFallback) &&
    !('id' in optionsOrFallback && 'url' in optionsOrFallback);
  const hideOnOpen = isOptionsBag ? optionsOrFallback.hideOnOpen : undefined;
  const checkpoint = isOptionsBag ? optionsOrFallback.checkpoint : undefined;
  const restorePreBoost = isOptionsBag
    ? optionsOrFallback.restorePreBoost
    : undefined;
  const rollbackFailedSave = isOptionsBag
    ? optionsOrFallback.rollbackFailedSave
    : undefined;
  const previousSaved = isOptionsBag
    ? optionsOrFallback.previousSaved
    : undefined;
  const fallbackArticle = isOptionsBag
    ? optionsOrFallback.fallbackArticle
    : (optionsOrFallback as OfflineArticle | undefined);
  return applyMutationsToCachedArticles(
    userScope,
    [
      {
        articleId,
        type,
        hideOnOpen,
        checkpoint,
        fallbackArticle,
        restorePreBoost,
        rollbackFailedSave,
        previousSaved,
      },
    ],
    expectedGeneration,
  );
}

export interface ReconcileMutedArticlesOptions {
  articleIds: readonly string[];
  action: 'mute' | 'undo';
  rule?: string;
  fallbackArticles?: ReadonlyArray<OfflineArticle>;
  expectedGeneration?: number;
}

export async function reconcileMutedArticlesInCache(
  userScope: string,
  options: ReconcileMutedArticlesOptions,
): Promise<void> {
  const generation = options.expectedGeneration ?? clearGeneration;
  if (generation !== clearGeneration || inFlightClears > 0) {
    return;
  }

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of options.articleIds) {
    const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
  }
  if (uniqueIds.length === 0) return;

  const fallbackById = new Map<string, OfflineArticle>();
  for (const article of options.fallbackArticles ?? []) {
    if (article?.id) {
      fallbackById.set(article.id, article);
    }
  }

  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(userScope, generation);
    if (!scope || generation !== clearGeneration) return;

    const articles = await getScopedArticles(scope);
    if (generation !== clearGeneration) return;

    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();
    const filterRuleMatch =
      options.action === 'mute'
        ? sanitizeFilterRuleMatch(options.rule)
        : undefined;

    for (const articleId of uniqueIds) {
      const original = byId.get(articleId);
      const base = original ?? fallbackById.get(articleId);
      if (!base) continue;

      const merged =
        options.action === 'mute'
          ? mergeArticleWithPrevious(base, original, {
              hidden: true,
              hide_on_open: false,
              history_cached: false,
              hide_reason: 'filter_rule',
              filter_rule_match: filterRuleMatch ?? null,
              filter_rule_type: filterRuleMatch ? 'block' : null,
              filter_rule_scope: filterRuleMatch ? 'feed' : null,
            })
          : mergeArticleWithPrevious(base, original, {
              hidden: false,
              hide_on_open: false,
              hide_reason: null,
              filter_rule_match: null,
              filter_rule_type: null,
              filter_rule_scope: null,
            });

      const updated = makeCachedArticle(
        scope,
        {
          ...merged,
          preBoostState: null,
        },
        original,
      );

      if (original && updated === original) {
        changed.delete(articleId);
      } else {
        changed.set(articleId, updated);
      }
    }

    if (changed.size === 0 || generation !== clearGeneration) return;

    let recordsToWrite = [...changed.values()];
    const protectedTargetKeys = new Set(
      recordsToWrite.map((article) => article.key),
    );
    await withQuotaRecovery(
      () => putRecords('articles', recordsToWrite),
      async (pass) => {
        const eviction = await evictCachedDataForQuotaInternal(scope, pass, {
          protectedArticleKeys: protectedTargetKeys,
        });
        if (!eviction.freed && pass >= MAX_QUOTA_EVICTION_PASSES) {
          let strippedAny = false;
          recordsToWrite = recordsToWrite.map((article) => {
            if (
              article.saved !== true &&
              estimateArticleBodyBytes(article) > 0
            ) {
              strippedAny = true;
              return { ...article, content: null };
            }
            return article;
          });
          return strippedAny;
        }
        return eviction.freed;
      },
    );
    notifyOfflineArticlesChanged();
  });
}

export async function updateCachedArticleSnoozedUntil(
  userScope: string,
  articleIds: readonly string[],
  snoozedUntil: number | null,
  expectedGeneration = clearGeneration,
): Promise<void> {
  if (expectedGeneration !== clearGeneration || inFlightClears > 0) {
    return;
  }

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of articleIds) {
    const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
  }
  if (uniqueIds.length === 0) return;

  const normalizedSnoozedUntil =
    typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)
      ? snoozedUntil
      : null;

  return serialize(async () => {
    const scope = await resolveWritableScopeInternal(
      userScope,
      expectedGeneration,
    );
    if (!scope || expectedGeneration !== clearGeneration) return;

    const articles = await getScopedArticles(scope);
    if (expectedGeneration !== clearGeneration) return;

    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();

    for (const articleId of uniqueIds) {
      const original = byId.get(articleId);
      if (!original) continue;

      const updated = makeCachedArticle(
        scope,
        {
          ...original,
          snoozed_until: normalizedSnoozedUntil,
        },
        original,
      );

      if (updated === original) {
        changed.delete(articleId);
      } else {
        changed.set(articleId, updated);
      }
    }

    if (changed.size === 0 || expectedGeneration !== clearGeneration) return;

    let recordsToWrite = [...changed.values()];
    const protectedTargetKeys = new Set(
      recordsToWrite.map((article) => article.key),
    );
    await withQuotaRecovery(
      () => putRecords('articles', recordsToWrite),
      async (pass) => {
        const eviction = await evictCachedDataForQuotaInternal(scope, pass, {
          protectedArticleKeys: protectedTargetKeys,
        });
        if (!eviction.freed && pass >= MAX_QUOTA_EVICTION_PASSES) {
          let strippedAny = false;
          recordsToWrite = recordsToWrite.map((article) => {
            if (
              article.saved !== true &&
              estimateArticleBodyBytes(article) > 0
            ) {
              strippedAny = true;
              return { ...article, content: null };
            }
            return article;
          });
          return strippedAny;
        }
        return eviction.freed;
      },
    );
    notifyOfflineArticlesChanged();
  });
}

export async function clearOfflinePrivateData(): Promise<void> {
  cancelScheduledOfflineArticleBodyRefresh();
  latestRequestedScope = null;
  clearGeneration += 1;
  abortActiveHeroImagePrefetches();
  const clearGen = clearGeneration;
  inFlightClears += 1;
  cachedGlobalSettingsByScope.clear();
  cachedStateAnchorByScope.clear();
  clearOnlineSaves();
  clearReaderWebStorage();
  try {
    await serialize(async () => {
      let cleanupError: unknown;
      cachedGlobalSettingsByScope.clear();
      cachedStateAnchorByScope.clear();
      clearOnlineSaves();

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
