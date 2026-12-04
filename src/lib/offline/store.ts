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
  isValidOfflineHideReason,
  matchesOfflineVisibility,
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
  type GetCachedArticlesOptions,
  type OfflineArticle,
  type OfflineArticleSort,
  type OfflineDigest,
  type OfflineHideReason,
  type OfflineJsonValue,
  type OfflineMutation,
  type OfflineMutationType,
  type OfflineLibrarySnapshot,
  type OfflineStorageLimits,
} from './types';

const ACTIVE_SCOPE_KEY = 'active-scope';

export const OFFLINE_ARTICLES_CHANGED_EVENT =
  'feed-me-maybe:offline-articles-changed';

let operationQueue: Promise<void> = Promise.resolve();
let clearGeneration = 0;
let inFlightActivations = 0;
let latestRequestedScope: string | null = null;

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
  };
}

async function activateOfflineUserInternal(userScope: string): Promise<string> {
  const scope = normalizeOfflineScope(userScope);
  const previousScope = await getMetaValue(ACTIVE_SCOPE_KEY);

  // Account switches are a hard privacy boundary. A single-origin PWA must
  // not leave the previous account's articles available to the next one.
  if (previousScope !== undefined && previousScope !== scope) {
    cancelScheduledOfflineArticleBodyRefresh();
    clearGeneration += 1;
    await clearOfflineStores();
    clearReaderWebStorage();
    await clearPrivateCacheStorage().catch(() => undefined);
  }

  if (previousScope !== scope) {
    await putMetaValue(ACTIVE_SCOPE_KEY, scope);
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
  inFlightActivations += 1;
  try {
    return await serialize(() => activateOfflineUserInternal(requestedScope));
  } finally {
    inFlightActivations -= 1;
  }
}

async function resolveWritableScopeInternal(
  userScope: string,
): Promise<string | null> {
  const scope = normalizeOfflineScope(userScope);
  if (
    inFlightActivations > 0 &&
    latestRequestedScope !== null &&
    latestRequestedScope !== scope
  ) {
    return null;
  }
  const currentActiveScope = await getMetaValue(ACTIVE_SCOPE_KEY);
  if (currentActiveScope !== undefined && currentActiveScope !== scope) {
    return null;
  }
  if (currentActiveScope === undefined) {
    await putMetaValue(ACTIVE_SCOPE_KEY, scope);
    await putMetaValue('cache-version', OFFLINE_CACHE_VERSION);
  }
  return scope;
}

export async function resolveWritableScope(
  userScope: string,
): Promise<string | null> {
  return serialize(() => resolveWritableScopeInternal(userScope));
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

function preserveHideReason(
  incoming: OfflineArticle,
  previous?: CachedArticle,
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
  previous?: CachedArticle,
  extra?: Partial<OfflineArticle>,
): OfflineArticle {
  const hideReason = preserveHideReason(incoming, previous);
  const stateChangedAt =
    incoming.state_changed_at !== undefined
      ? incoming.state_changed_at
      : previous?.state_changed_at;
  const savedAt =
    incoming.saved_at !== undefined ? incoming.saved_at : previous?.saved_at;
  return {
    ...previous,
    ...incoming,
    ...extra,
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
  };
}

function makeCachedArticle(
  scope: string,
  article: OfflineArticle,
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
    (previous.updated_at ?? null) !== (next.updated_at ?? null) ||
    (previous.feed_id ?? null) !== (next.feed_id ?? null) ||
    (previous.feed_title ?? null) !== (next.feed_title ?? null) ||
    (previous.feed_url ?? null) !== (next.feed_url ?? null) ||
    (previous.feed_site_url ?? null) !== (next.feed_site_url ?? null) ||
    (previous.feed_category ?? null) !== (next.feed_category ?? null) ||
    (previous.feed_open_mode ?? null) !== (next.feed_open_mode ?? null) ||
    (previous.feed_enabled ?? null) !== (next.feed_enabled ?? null) ||
    (previous.cleared_at ?? null) !== (next.cleared_at ?? null) ||
    Boolean(previous.read) !== Boolean(next.read) ||
    (previous.read_at ?? null) !== (next.read_at ?? null) ||
    Boolean(previous.saved) !== Boolean(next.saved) ||
    (previous.saved_at ?? null) !== (next.saved_at ?? null) ||
    Boolean(previous.hidden) !== Boolean(next.hidden) ||
    Boolean(previous.hide_on_open) !== Boolean(next.hide_on_open) ||
    Boolean(previous.history_cached) !== Boolean(next.history_cached) ||
    Boolean(previous.rejected) !== Boolean(next.rejected) ||
    Boolean(previous.thumbs_up) !== Boolean(next.thumbs_up) ||
    Boolean(previous.thumbs_down) !== Boolean(next.thumbs_down) ||
    (previous.hide_reason ?? null) !== (next.hide_reason ?? null) ||
    (previous.state_changed_at ?? null) !== (next.state_changed_at ?? null) ||
    (previous.heuristic_score ?? null) !== (next.heuristic_score ?? null) ||
    (previous.combined_score ?? null) !== (next.combined_score ?? null) ||
    (previous.offline_rank_score ?? null) !==
      (next.offline_rank_score ?? null) ||
    Boolean(previous.local_only) !== Boolean(next.local_only)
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
    ...rest
  } = article as T & {
    title_highlight?: unknown;
    summary_highlight?: unknown;
    content_highlight?: unknown;
    feed_title_highlight?: unknown;
    author_highlight?: unknown;
    category_highlight?: unknown;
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

  return {
    ...(rest as T),
    ...(article.feed_enabled !== undefined && article.feed_enabled !== null
      ? { feed_enabled: Boolean(article.feed_enabled) }
      : {}),
    ...(article.hide_on_open !== undefined && article.hide_on_open !== null
      ? { hide_on_open: Boolean(article.hide_on_open) }
      : {}),
    ...(article.history_cached !== undefined && article.history_cached !== null
      ? { history_cached: Boolean(article.history_cached) }
      : {}),
    ...(article.rejected !== undefined && article.rejected !== null
      ? { rejected }
      : thumbsDown
        ? { rejected: true }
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
    return bDate - aDate || b.id.localeCompare(a.id);
  }
  if (sort === 'oldest') {
    const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
    const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
    return aDate - bDate || a.id.localeCompare(b.id);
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

function applyPendingIntentFromIndex(
  article: OfflineArticle,
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
): OfflineArticle {
  const articleMutations = activeByArticleId.get(article.id);
  if (!articleMutations || articleMutations.length === 0) {
    return article;
  }
  return articleMutations.reduce(
    (current, mutation) => applyMutationToArticle(current, mutation.type),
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

function trimArticles(
  records: CachedArticle[],
  limits: ReturnType<typeof normalizeLimits>,
  protectedSavedKeys: Set<string> = new Set(),
): CachedArticle[] {
  const savedArticles = records
    .filter((article) => article.saved === true)
    .sort(sortSavedArticles);
  const protectedSaved = savedArticles.filter((article) =>
    protectedSavedKeys.has(article.key),
  );
  const otherSaved = savedArticles
    .filter((article) => !protectedSavedKeys.has(article.key))
    .slice(0, Math.max(0, limits.savedArticles - protectedSaved.length));
  const saved = [...protectedSaved, ...otherSaved];
  const savedKeys = new Set(saved.map((article) => article.key));
  const nonSaved = records.filter((article) => !savedKeys.has(article.key));
  const history = nonSaved
    .filter(
      (article) =>
        article.history_cached === true &&
        matchesOfflineVisibility(article, 'history'),
    )
    .sort(sortHistoryArticles)
    .slice(0, limits.historyArticles);
  const historyKeys = new Set(history.map((article) => article.key));
  const afterHistory = nonSaved.filter(
    (article) =>
      article.history_cached !== true && !historyKeys.has(article.key),
  );
  const recoveryCandidates = afterHistory
    .filter(isCachedRecoveryCandidate)
    .sort(sortRecoveryArticles)
    .slice(0, limits.recoveryArticles);
  const recoveryKeys = new Set(
    recoveryCandidates.map((article) => article.key),
  );
  const visiblePool = afterHistory.filter(
    (article) =>
      !recoveryKeys.has(article.key) && !isCachedRecoveryCandidate(article),
  );
  const unreadVisible = visiblePool
    .filter((article) => !article.read && matchesOfflineVisibility(article))
    .sort(sortArticles);
  const restVisible = visiblePool
    .filter((article) => article.read || !matchesOfflineVisibility(article))
    .sort(sortArticles);
  const recent = [...unreadVisible, ...restVisible].slice(0, limits.articles);
  return [...saved, ...recent, ...history, ...recoveryCandidates];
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
        isActiveOutboxMutation(candidate) &&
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

function getProtectedSavedKeys(
  existing: CachedArticle[],
  activeByArticleId: ReadonlyMap<string, readonly OfflineMutation[]>,
  pendingSaveKeys: Set<string>,
): Set<string> {
  const protectedKeys = new Set(pendingSaveKeys);
  for (const article of existing) {
    if (article.local_only !== true) continue;
    const resolved = applyPendingIntentFromIndex(article, activeByArticleId);
    if (resolved.saved === true) {
      protectedKeys.add(article.key);
    }
  }
  return protectedKeys;
}

function notifyOfflineArticlesChanged(): void {
  if (
    typeof globalThis.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    globalThis.dispatchEvent(new CustomEvent(OFFLINE_ARTICLES_CHANGED_EVENT));
  }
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

export async function cacheArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  const generation = clearGeneration;
  return serialize(async () => {
    if (generation !== clearGeneration) return;
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope);
    if (!scope || generation !== clearGeneration) return;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
    );
    const merged = new Map(existing.map((article) => [article.key, article]));
    for (const article of articles) {
      if (article.id) {
        const key = scopedKey(scope, article.id);
        const previous = merged.get(key);
        const withLocalIntent = applyPendingIntentFromIndex(
          mergeArticleWithPrevious(article, previous),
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
    );
    await commitArticleChanges(existing, kept);
  });
}

export async function cacheSavedArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  const generation = clearGeneration;
  return serialize(async () => {
    if (generation !== clearGeneration) return;
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope);
    if (!scope || generation !== clearGeneration) return;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
    );
    const incomingIds = new Set(articles.map((article) => article.id));
    const retained = existing
      .map((article) =>
        makeCachedArticle(
          scope,
          applyPendingIntentFromIndex(article, activeByArticleId),
          article,
          timestamp,
        ),
      )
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
      const withLocalIntent = applyPendingIntentFromIndex(
        mergeArticleWithPrevious(article, previous, { saved: true }),
        activeByArticleId,
      );
      return makeCachedArticle(scope, withLocalIntent, previous, timestamp);
    });
    for (const article of incoming) merged.set(article.key, article);
    const kept = trimArticles(
      [...merged.values()],
      normalizeLimits(limits),
      protectedSavedKeys,
    );
    await commitArticleChanges(existing, kept);
  });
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
  const articles = (await getScopedArticles(scope))
    .filter((article) => matchesOfflineVisibility(article, 'history'))
    .sort(sortHistoryArticles);
  return articles.slice(0, maxItems);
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
): Promise<void> {
  const generation = clearGeneration;
  return serialize(async () => {
    if (generation !== clearGeneration) return;
    const scope = await resolveWritableScopeInternal(userScope);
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
): Promise<void> {
  const generation = clearGeneration;
  let writable = false;
  await serialize(async () => {
    if (generation !== clearGeneration) return;
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope);
    if (!scope || generation !== clearGeneration) return;
    writable = true;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      pendingSaveKeys,
    );
    const pendingArticleKeys = new Set(
      [...activeByArticleId.keys()].map((articleId) =>
        scopedKey(scope, articleId),
      ),
    );
    const existingByKey = new Map(
      existing.map((article) => [article.key, article]),
    );
    const reconciled = new Map<string, CachedArticle>();
    const savedSnapshotIds = Array.isArray(snapshot.savedArticles)
      ? new Set(snapshot.savedArticles.map((article) => article.id))
      : null;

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
      const withLocalIntent = applyPendingIntentFromIndex(
        mergeArticleWithPrevious(article, previous),
        activeByArticleId,
      );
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
      const isProtectedSaved = protectedSavedKeys.has(previous.key);
      if (isProtectedSaved || pendingArticleKeys.has(previous.key)) {
        const withLocalIntent = applyPendingIntentFromIndex(
          {
            ...previous,
            saved: isProtectedSaved,
          },
          activeByArticleId,
        );
        reconciled.set(
          previous.key,
          makeCachedArticle(scope, withLocalIntent, previous, timestamp),
        );
      }
    }

    const kept = trimArticles(
      [...reconciled.values()],
      normalizeLimits(limits),
      protectedSavedKeys,
    );
    await commitArticleChanges(existing, kept);
  });

  if (!writable || generation !== clearGeneration) return;
  for (const digest of snapshot.digests ?? []) {
    if (generation !== clearGeneration) return;
    await cacheDigest(userScope, digest, limits);
  }
}

export type ReconcileCachedFeedAction =
  | { type: 'delete' }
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
    if (generation !== clearGeneration) return;
    const timestamp = now();
    const scope = await resolveWritableScopeInternal(userScope);
    if (!scope || generation !== clearGeneration) return;
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    if (generation !== clearGeneration) return;
    const activeByArticleId = buildActiveMutationsByArticleId(scope, pending);
    const protectedSavedKeys = getProtectedSavedKeys(
      existing,
      activeByArticleId,
      getPendingSaveKeys(scope, pending),
    );
    const updated: CachedArticle[] = [];

    for (const article of existing) {
      const action = article.feed_id
        ? actionsByFeedId.get(article.feed_id)
        : undefined;
      if (!action) {
        updated.push(article);
        continue;
      }
      if (action.type === 'delete') {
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
            ...(action.category !== undefined
              ? { feed_category: action.category }
              : {}),
            ...(action.openMode !== undefined
              ? { feed_open_mode: action.openMode }
              : {}),
          },
          article,
          timestamp,
        ),
      );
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

  const generation = clearGeneration;
  const response = await fetchImpl('/api/offline/articles', {
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return false;

  const payload: unknown = await response.json();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const snapshot = payload as {
    articles?: unknown;
    savedArticles?: unknown;
    historyArticles?: unknown;
    recoveryArticles?: unknown;
  };
  if (
    !Array.isArray(snapshot.articles) ||
    !Array.isArray(snapshot.savedArticles)
  ) {
    return false;
  }

  if (generation !== clearGeneration) return false;
  const scopeAfterFetch = await resolveWritableScope(userScope);
  if (!scopeAfterFetch || generation !== clearGeneration) return false;

  await cacheOfflineSnapshot(userScope, {
    articles: snapshot.articles.filter(isOfflineArticle),
    savedArticles: snapshot.savedArticles.filter(isOfflineArticle),
    historyArticles: Array.isArray(snapshot.historyArticles)
      ? snapshot.historyArticles.filter(isOfflineArticle)
      : [],
    ...(Array.isArray(snapshot.recoveryArticles)
      ? { recoveryArticles: snapshot.recoveryArticles.filter(isOfflineArticle) }
      : {}),
  });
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
): Promise<void> {
  if (mutations.length === 0) return;
  const generation = clearGeneration;
  return serialize(async () => {
    if (generation !== clearGeneration) return;
    const scope = await resolveWritableScopeInternal(userScope);
    if (!scope || generation !== clearGeneration) return;
    const articles = await getScopedArticles(scope);
    if (generation !== clearGeneration) return;
    const byId = new Map(articles.map((item) => [item.id, item]));
    const changed = new Map<string, CachedArticle>();
    for (const { articleId, type } of mutations) {
      const original = byId.get(articleId);
      const current = changed.get(articleId) ?? original;
      if (!current || !original) continue;
      const updated = makeCachedArticle(
        scope,
        applyMutationToArticle(current, type),
        original,
      );
      if (updated !== original) {
        changed.set(articleId, updated);
      } else {
        changed.delete(articleId);
      }
    }
    if (changed.size === 0) return;
    await putRecords('articles', [...changed.values()]);
    notifyOfflineArticlesChanged();
  });
}

export async function applyMutationToCachedArticle(
  userScope: string,
  articleId: string,
  type: OfflineMutationType,
): Promise<void> {
  return applyMutationsToCachedArticles(userScope, [{ articleId, type }]);
}

export const OFFLINE_PRIVATE_DATA_CLEARED_EVENT =
  'feed-me-maybe:private-data-cleared';
export const PRIVATE_CACHE_NAMES = ['feed-me-maybe-article-images-v1'] as const;
const READING_PROGRESS_STORAGE_KEY = 'feed-me-maybe:reading-progress';
const SIDEBAR_OPEN_CATEGORIES_STORAGE_KEY =
  'feed-me-maybe:sidebar-open-categories';
const READER_QUEUE_STORAGE_KEY = 'feed-me-maybe:reader-queue';
const ARTICLE_LIST_SCROLL_KEY_PREFIX = 'feed-me-maybe:article-list-scroll:';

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
  const host = globalThis as unknown as BrowserStorageHost;
  if (typeof host.window?.dispatchEvent === 'function') {
    host.window.dispatchEvent(
      new CustomEvent(OFFLINE_PRIVATE_DATA_CLEARED_EVENT),
    );
  }
  removeReaderWebStorageEntries();
}

export async function clearPrivateCacheStorage(): Promise<void> {
  if (typeof caches === 'undefined') return;
  let keysError: unknown;
  let targets: readonly string[] = PRIVATE_CACHE_NAMES;
  if (typeof caches.keys === 'function') {
    try {
      const cacheNames = await caches.keys();
      targets = cacheNames.filter((name) =>
        (PRIVATE_CACHE_NAMES as readonly string[]).includes(name),
      );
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

export async function clearOfflinePrivateData(): Promise<void> {
  cancelScheduledOfflineArticleBodyRefresh();
  latestRequestedScope = null;
  clearGeneration += 1;
  clearReaderWebStorage();
  return serialize(async () => {
    let cleanupError: unknown;

    removeReaderWebStorageEntries();

    try {
      await clearOfflineStores();
    } catch (error) {
      cleanupError ??= error;
      await putMetaValue(ACTIVE_SCOPE_KEY, '').catch(() => undefined);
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
}
