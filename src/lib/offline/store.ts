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
  type CacheSavedArticlesOptions,
  type GetCachedArticlesOptions,
  type OfflineArticle,
  type OfflineDigest,
  type OfflineHideReason,
  type OfflineJsonValue,
  type OfflineMutation,
  type OfflineMutationType,
  type OfflineLibrarySnapshot,
  type OfflineStorageLimits,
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
  extra?: Partial<OfflineArticle>,
): OfflineArticle {
  const mergedFields = mergeDefinedArticleFields(previous, incoming);
  const withExtra = extra
    ? mergeDefinedArticleFields(mergedFields, extra as OfflineArticle)
    : mergedFields;
  const hideReason = preserveHideReason(withExtra, previous);
  const stateChangedAt =
    withExtra.state_changed_at !== undefined
      ? withExtra.state_changed_at
      : previous?.state_changed_at;
  return {
    ...withExtra,
    content: preserveArticleContent(incoming.content, previous?.content),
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
    Boolean(previous.local_only) !== Boolean(next.local_only)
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

function compareNewestArticles(a: CachedArticle, b: CachedArticle): number {
  const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
  const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
  return bDate - aDate || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

function compareOldestArticles(a: CachedArticle, b: CachedArticle): number {
  const aDate = a.published_at ?? a.fetched_at ?? a.updatedAt;
  const bDate = b.published_at ?? b.fetched_at ?? b.updatedAt;
  return aDate - bDate || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id);
}

function isActiveOutboxMutation(mutation: OfflineMutation): boolean {
  return mutation.state === 'pending' || mutation.state === 'processing';
}

function applyPendingIntent(
  scope: string,
  article: OfflineArticle,
  mutations: OfflineMutation[],
): OfflineArticle {
  return mutations
    .filter(
      (mutation) =>
        mutation.scope === scope &&
        mutation.articleId === article.id &&
        isActiveOutboxMutation(mutation),
    )
    .sort((a, b) => a.sequence - b.sequence)
    .reduce(
      (current, mutation) => applyMutationToArticle(current, mutation.type),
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

function trimArticles(
  records: CachedArticle[],
  limits: ReturnType<typeof normalizeLimits>,
  protectedSavedKeys: Set<string> = new Set(),
  pendingArticleKeys: Set<string> = new Set(),
): CachedArticle[] {
  const savedArticles = records
    .filter((article) => article.saved === true)
    .sort((a, b) => b.updatedAt - a.updatedAt);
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
    .filter((article) => pendingArticleKeys.has(article.key))
    .sort(sortArticles)
    .slice(0, limits.articles);
  const remainingVisible = visiblePool.filter(
    (article) => !pendingArticleKeys.has(article.key),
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

function dispatchBrowserEvent(type: string): void {
  const browserTarget = (
    globalThis as { window?: { dispatchEvent?: (event: Event) => boolean } }
  ).window;
  if (typeof browserTarget?.dispatchEvent === 'function') {
    browserTarget.dispatchEvent(new CustomEvent(type));
  }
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
    dispatchBrowserEvent('feed-me-maybe:offline-articles-changed');
  }
}

function createOfflineId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

function dispatchOutboxReplay(): void {
  dispatchBrowserEvent('feed-me-maybe:replay-outbox');
}

export async function getServerStateWatermark(
  userScope: string,
): Promise<number | null> {
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const value = await getMetaValue(`server-state-at:${scope}`);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  });
}

export async function advanceServerStateWatermark(
  userScope: string,
  serverStateAt: number,
): Promise<void> {
  if (!Number.isFinite(serverStateAt) || serverStateAt < 0) return;
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const key = `server-state-at:${scope}`;
    const normalized = Math.floor(serverStateAt);
    const prevValue = await getMetaValue(key);
    const previous =
      typeof prevValue === 'number' && Number.isFinite(prevValue)
        ? prevValue
        : null;
    if (previous === null || normalized > previous) {
      await putMetaValue(key, normalized);
    }
  });
}

async function evaluateServerWatermark(
  scope: string,
  serverStateAt?: number | null,
): Promise<boolean> {
  const watermarkKey = `server-state-at:${scope}`;
  const save404Key = `save-404-rollback:${scope}`;
  const prevValue = await getMetaValue(watermarkKey);
  const prevWatermark =
    typeof prevValue === 'number' && Number.isFinite(prevValue)
      ? prevValue
      : null;
  const save404Rollback = (await getMetaValue(save404Key)) === 1;
  const hasIncoming =
    typeof serverStateAt === 'number' &&
    Number.isFinite(serverStateAt) &&
    serverStateAt >= 0;
  const normalizedIncoming = hasIncoming ? Math.floor(serverStateAt) : null;
  const regressed =
    normalizedIncoming !== null &&
    prevWatermark !== null &&
    normalizedIncoming < prevWatermark;
  const isRollback = regressed || save404Rollback;

  if (save404Rollback) {
    await putMetaValue(save404Key, 0);
  }
  if (normalizedIncoming !== null) {
    await putMetaValue(watermarkKey, normalizedIncoming);
  }
  return isRollback;
}

async function requeueRollbackSaves(
  scope: string,
  existing: CachedArticle[],
  pending: OfflineMutation[],
  pendingSaveKeys: Set<string>,
  serverSavedIds: Set<string>,
  maxSaved: number,
): Promise<boolean> {
  const candidates = existing
    .map((article) => ({
      article,
      resolved: applyPendingIntent(scope, article, pending),
    }))
    .filter(
      ({ article, resolved }) =>
        resolved.saved === true &&
        !serverSavedIds.has(article.id) &&
        !pendingSaveKeys.has(article.key),
    )
    .sort((a, b) => b.article.updatedAt - a.article.updatedAt)
    .slice(0, Math.max(0, maxSaved - pendingSaveKeys.size));

  if (candidates.length === 0) return false;

  const scopedPending = pending.filter((mutation) => mutation.scope === scope);
  let nextSequence = Math.max(
    Number((await getMetaValue(`outbox-sequence:${scope}`)) || 0),
    0,
    ...scopedPending.map((mutation) => mutation.sequence),
  );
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
  await putMetaValue(`outbox-sequence:${scope}`, nextSequence);
  return true;
}

async function wakeRegeneratedSaves(
  scope: string,
  pending: OfflineMutation[],
  incomingIds: Set<string>,
): Promise<boolean> {
  if (incomingIds.size === 0) return false;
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
  if (woken.length === 0) return false;
  await putRecords('outbox', woken);
  return true;
}

export async function cacheArticles(
  userScope: string,
  articles: OfflineArticle[],
  limits: OfflineStorageLimits = {},
): Promise<void> {
  let shouldReplay = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await activateOfflineUserInternal(userScope);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const pendingArticleKeys = getPendingArticleKeys(scope, pending);
    const incomingIds = new Set(
      articles
        .filter((article) => article.id && !article.local_only)
        .map((article) => article.id),
    );
    shouldReplay = await wakeRegeneratedSaves(scope, pending, incomingIds);
    const merged = new Map(existing.map((article) => [article.key, article]));
    for (const article of articles) {
      if (article.id) {
        const key = scopedKey(scope, article.id);
        const previous = merged.get(key);
        const withLocalIntent = applyPendingIntent(
          scope,
          mergeArticleWithPrevious(article, previous, {
            local_only: article.local_only ?? false,
          }),
          pending,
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
      pendingSaveKeys,
      pendingArticleKeys,
    );
    await commitArticleChanges(existing, kept);
  });
  if (shouldReplay) dispatchOutboxReplay();
}

export async function cacheSavedArticles(
  userScope: string,
  articles: OfflineArticle[],
  options: CacheSavedArticlesOptions = {},
  legacyOptions: { serverStateAt?: number | null } = {},
): Promise<void> {
  if (
    options.offlineFallback === true ||
    (typeof options.snapshotAt === 'number' && options.snapshotAt <= 0)
  ) {
    return;
  }
  const serverStateAt = options.serverStateAt ?? legacyOptions.serverStateAt;
  let shouldReplay = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await activateOfflineUserInternal(userScope);
    const normalizedLimits = normalizeLimits(options);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const incomingIds = new Set(articles.map((article) => article.id));
    const isRollback = await evaluateServerWatermark(scope, serverStateAt);
    const requeued = isRollback
      ? await requeueRollbackSaves(
          scope,
          existing,
          pending,
          pendingSaveKeys,
          incomingIds,
          normalizedLimits.savedArticles,
        )
      : false;
    const pendingArticleKeys = getPendingArticleKeys(scope, pending);
    const woken = await wakeRegeneratedSaves(scope, pending, incomingIds);
    shouldReplay = requeued || woken;

    const retained = existing
      .map((article) => {
        const resolved = applyPendingIntent(scope, article, pending);
        return makeCachedArticle(
          scope,
          {
            ...resolved,
            ...(resolved.saved === true && !incomingIds.has(article.id)
              ? { local_only: true }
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
          pendingSaveKeys.has(article.key),
      );
    const merged = new Map(retained.map((article) => [article.key, article]));
    const incoming = articles.map((article) => {
      const key = scopedKey(scope, article.id);
      const previous = merged.get(key);
      const withLocalIntent = applyPendingIntent(
        scope,
        mergeArticleWithPrevious(article, previous, {
          local_only: false,
          saved: true,
        }),
        pending,
      );
      return makeCachedArticle(scope, withLocalIntent, previous, timestamp);
    });
    for (const article of incoming) merged.set(article.key, article);
    const kept = trimArticles(
      [...merged.values()],
      normalizedLimits,
      pendingSaveKeys,
      pendingArticleKeys,
    );
    await commitArticleChanges(existing, kept);
  });
  if (shouldReplay) dispatchOutboxReplay();
}

export async function getCachedArticles(
  userScope: string,
  options: GetCachedArticlesOptions = {},
): Promise<CachedArticle[]> {
  const scope = normalizeOfflineScope(userScope);
  const categoryFilter = options.category?.trim() || '';
  const comparator =
    options.sort === 'newest'
      ? compareNewestArticles
      : options.sort === 'oldest'
        ? compareOldestArticles
        : sortArticles;
  const articles = (await getScopedArticles(scope))
    .filter((article) => {
      if (options.savedOnly && article.saved !== true) return false;
      if (options.visibleOnly && !matchesOfflineVisibility(article)) {
        return false;
      }
      if (options.unreadOnly && article.read === true) return false;
      if (options.feedId && article.feed_id !== options.feedId) return false;
      if (categoryFilter) {
        const resolvedCategory = (
          article.feed_category ??
          (article.feed_id
            ? options.feedCategoryById?.[article.feed_id]
            : undefined) ??
          ''
        ).trim();
        if (resolvedCategory !== categoryFilter) return false;
      }
      return true;
    })
    .sort(comparator);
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
  } = {},
): Promise<T[]> {
  const scope = normalizeOfflineScope(userScope);
  const cachedArticles = await getScopedArticles(scope);
  const pending = (await getAllRecords<OfflineMutation>('outbox')).filter(
    (mutation) => mutation.scope === scope,
  );
  const cachedById = new Map(cachedArticles.map((item) => [item.id, item]));
  const pendingSaveIds = getPendingSaveArticleIds(scope, pending);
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
    const resolved = applyPendingIntent(
      scope,
      mergeArticleWithPrevious(article, cached, {
        local_only: Boolean(article.local_only),
      }),
      pending,
    ) as T;
    if (options.savedOnly && resolved.saved !== true) continue;
    if (options.unreadOnly && resolved.read === true) continue;
    if (options.visibleOnly && !matchesOfflineVisibility(resolved)) continue;
    seenIds.add(resolved.id);
    reconciled.push(resolved);
  }

  if (options.includeRetainedSaved) {
    const retained = cachedArticles
      .sort(sortArticles)
      .map((item) => applyPendingIntent(scope, item, pending))
      .filter(
        (item) =>
          item.saved === true &&
          !serverIds.has(item.id) &&
          !seenIds.has(item.id) &&
          (options.isFullSavedSnapshot
            ? true
            : Boolean(item.local_only) || pendingSaveIds.has(item.id)),
      )
      .map((item) => ({ ...item, local_only: true }) as unknown as T);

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
  let shouldReplay = false;
  await serialize(async () => {
    const timestamp = now();
    const scope = await activateOfflineUserInternal(userScope);
    const normalizedLimits = normalizeLimits(limits);
    const existing = await getScopedArticles(scope);
    const pending = await getAllRecords<OfflineMutation>('outbox');
    const pendingSaveKeys = getPendingSaveKeys(scope, pending);
    const serverSavedIds = new Set(
      (snapshot.savedArticles ?? [])
        .map((article) => article.id)
        .filter(Boolean),
    );
    const isRollback = await evaluateServerWatermark(
      scope,
      snapshot.serverStateAt,
    );
    const requeued = isRollback
      ? await requeueRollbackSaves(
          scope,
          existing,
          pending,
          pendingSaveKeys,
          serverSavedIds,
          normalizedLimits.savedArticles,
        )
      : false;
    const pendingArticleKeys = getPendingArticleKeys(scope, pending);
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
    ];
    const incomingIds = new Set(
      incomingArticles.map((article) => article.id).filter(Boolean),
    );
    const woken = await wakeRegeneratedSaves(scope, pending, incomingIds);
    shouldReplay = requeued || woken;

    for (const article of incomingArticles) {
      if (!article.id) continue;
      const key = scopedKey(scope, article.id);
      const previous = reconciled.get(key) ?? existingByKey.get(key);
      const withLocalIntent = applyPendingIntent(
        scope,
        mergeArticleWithPrevious(article, previous, {
          local_only: false,
        }),
        pending,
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
      if (
        pendingSaveKeys.has(previous.key) ||
        pendingArticleKeys.has(previous.key)
      ) {
        const withLocalIntent = applyPendingIntent(
          scope,
          {
            ...previous,
            saved: isRollback ? previous.saved : false,
            local_only: false,
          },
          pending,
        );
        reconciled.set(
          previous.key,
          makeCachedArticle(
            scope,
            {
              ...withLocalIntent,
              local_only: withLocalIntent.saved === true,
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
      pendingSaveKeys,
      pendingArticleKeys,
    );
    await commitArticleChanges(existing, kept);
  });

  if (shouldReplay) dispatchOutboxReplay();

  for (const digest of snapshot.digests ?? []) {
    await cacheDigest(userScope, digest, limits);
  }
}

export async function reconcileCachedFeed(
  userScope: string,
  feedId: string,
  action:
    | { type: 'delete'; articleIds?: string[] }
    | { type: 'clear' }
    | {
        type: 'update';
        enabled?: boolean;
        title?: string | null;
        openMode?: string | null;
        category?: string | null;
      },
): Promise<void> {
  return serialize(async () => {
    const timestamp = now();
    const scope = normalizeOfflineScope(userScope);
    const existing = await getScopedArticles(scope);
    const updated: CachedArticle[] = [];
    const deletedArticleIds = new Set(
      action.type === 'delete' ? (action.articleIds ?? []) : [],
    );

    for (const article of existing) {
      if (article.feed_id !== feedId) {
        updated.push(article);
        continue;
      }
      if (action.type === 'delete') {
        deletedArticleIds.add(article.id);
        continue;
      }
      if (action.type === 'clear') {
        if (article.saved === true) {
          updated.push(article);
        }
        continue;
      }
      if (action.type !== 'update') continue;
      const nextEnabled =
        action.enabled ?? Boolean(article.feed_enabled ?? true);
      if (!nextEnabled && article.saved !== true) {
        continue;
      }
      updated.push(
        makeCachedArticle(
          scope,
          {
            ...article,
            feed_enabled: nextEnabled,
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

    if (action.type === 'delete' && deletedArticleIds.size > 0) {
      const pending = await getAllRecords<OfflineMutation>('outbox');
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
    recoveryArticles?: unknown;
    serverStateAt?: unknown;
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
    ...(Array.isArray(snapshot.recoveryArticles)
      ? { recoveryArticles: snapshot.recoveryArticles.filter(isOfflineArticle) }
      : {}),
    serverStateAt:
      typeof snapshot.serverStateAt === 'number' &&
      Number.isFinite(snapshot.serverStateAt)
        ? snapshot.serverStateAt
        : undefined,
  });
  return true;
}

export async function applyMutationsToCachedArticles(
  userScope: string,
  mutations: ReadonlyArray<{ articleId: string; type: OfflineMutationType }>,
): Promise<void> {
  if (mutations.length === 0) return;
  return serialize(async () => {
    const scope = normalizeOfflineScope(userScope);
    const unsaveIds = new Set(
      mutations
        .filter((item) => item.type === 'unsave')
        .map((item) => item.articleId),
    );
    if (unsaveIds.size > 0) {
      const pending = await getAllRecords<OfflineMutation>('outbox');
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
    dispatchBrowserEvent('feed-me-maybe:offline-articles-changed');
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
