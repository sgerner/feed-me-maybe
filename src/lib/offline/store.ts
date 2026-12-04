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
import { normalizeCategoryKey } from '#lib/category.ts';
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
  return serialize(async () => {
    const timestamp = now();
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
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
  return serialize(async () => {
    const timestamp = now();
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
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
  const category = normalizeCategoryKey(options.category);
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
          normalizeCategoryKey(article.feed_category) ||
          (article.feed_id
            ? normalizeCategoryKey(options.feedCategoryById?.[article.feed_id])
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
  options: { preserveArticleOrder?: boolean } = {},
): Promise<void> {
  return serialize(async () => {
    const scope = await activateOfflineUserInternal(userScope);
    if (isDigestPayloadEmpty(digest.payload)) {
      return;
    }

    const digestLimit = normalizeLimits(limits).digests;
    const existing = (await getAllRecords<CachedDigest>('digests')).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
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
  await serialize(async () => {
    const timestamp = now();
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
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

  for (const digest of [...(snapshot.digests ?? [])].reverse()) {
    await cacheDigest(userScope, digest, limits, {
      preserveArticleOrder: true,
    });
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

function isFlagTrue(value: unknown): boolean {
  return value === true || value === 1;
}

function reconcileDigestPayloadForFeed(
  payload: OfflineJsonValue,
  feedId: string,
  action: ReconcileCachedFeedAction,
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
    const isDisabled =
      action.enabled === false ||
      (action.enabled === undefined &&
        (art.feed_enabled === false || art.feed_enabled === 0));
    if (isDisabled) {
      changed = true;
      if (artId) removedIds.add(artId);
      return { keep: false, article: null };
    }

    const nextTitle =
      action.title !== undefined ? action.title : art.feed_title;
    const nextCategory =
      action.category !== undefined ? action.category : art.feed_category;
    const nextOpenMode =
      action.openMode !== undefined ? action.openMode : art.feed_open_mode;
    if (
      nextTitle !== art.feed_title ||
      nextCategory !== art.feed_category ||
      nextOpenMode !== art.feed_open_mode
    ) {
      changed = true;
      return {
        keep: true,
        article: {
          ...art,
          ...(action.title !== undefined ? { feed_title: action.title } : {}),
          ...(action.category !== undefined
            ? { feed_category: action.category }
            : {}),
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
              (action.type === 'update' && action.enabled === false)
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

async function reconcileCachedFeedMap(
  userScope: string,
  actionsByFeedId: ReadonlyMap<string, ReconcileCachedFeedAction>,
): Promise<void> {
  if (actionsByFeedId.size === 0) return;

  return serialize(async () => {
    const timestamp = now();
    const scope = normalizeOfflineScope(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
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

    const existingDigests = (
      await getAllRecords<CachedDigest>('digests')
    ).filter(
      (item) =>
        item.scope === scope && item.cacheVersion === OFFLINE_CACHE_VERSION,
    );
    const updatedDigests: CachedDigest[] = [];
    const deletedDigestKeys: string[] = [];
    for (const digest of existingDigests) {
      let currentPayload = digest.payload;
      let digestChanged = false;
      let digestEmpty = false;
      for (const [feedId, action] of actionsByFeedId) {
        const reconciled = reconcileDigestPayloadForFeed(
          currentPayload,
          feedId,
          action,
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
        deletedDigestKeys.push(digest.key);
        continue;
      }
      updatedDigests.push({
        ...digest,
        payload: currentPayload,
        updatedAt: digest.updatedAt,
      });
    }
    if (updatedDigests.length > 0 || deletedDigestKeys.length > 0) {
      await replaceRecords('digests', updatedDigests, deletedDigestKeys);
    }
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
    historyArticles: Array.isArray(snapshot.historyArticles)
      ? snapshot.historyArticles.filter(isOfflineArticle)
      : [],
    ...(Array.isArray(snapshot.recoveryArticles)
      ? { recoveryArticles: snapshot.recoveryArticles.filter(isOfflineArticle) }
      : {}),
    ...(Array.isArray(snapshot.digests)
      ? { digests: snapshot.digests.filter(isOfflineDigest) }
      : {}),
  });
  return true;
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
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const articles = await getScopedArticles(scope);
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

export async function clearOfflinePrivateData(): Promise<void> {
  cancelScheduledOfflineArticleBodyRefresh();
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
