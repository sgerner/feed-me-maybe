import { isArticleSnoozed } from '#lib/article-snooze.ts';
import {
  buildRandomArticleApiUrl,
  type ArticlePickerQueryOptions,
  type ArticlePickerScope,
} from '#lib/article-picker.ts';
import {
  hasNormalizedArticleTag,
  normalizeArticleTagKey,
} from '#lib/article-tags.ts';
import {
  clearSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';
import {
  getCachedArticles,
  isArticleInProgress,
  isTransientHttpStatus,
  isTransientNetworkError,
  matchesOfflineVisibility,
  type OfflineArticle,
} from '#lib/offline/index.ts';

const ARTICLE_PICKER_TIMEOUT_MS = 12_000;

export interface ArticlePickerResult {
  article: OfflineArticle | null;
  totalMatching: number;
}

export interface PickRandomArticleOptions extends ArticlePickerQueryOptions {
  userScope: string;
  offline?: boolean;
  cachedArticles?: readonly OfflineArticle[];
  fetchImpl?: typeof fetch;
}

export interface PickRandomArticleOutcome extends ArticlePickerResult {
  offlineFallback: boolean;
  error?: string;
}

export function pickOfflineRandomArticle(
  articles: readonly OfflineArticle[],
  options: ArticlePickerQueryOptions & {
    now?: number;
    random?: () => number;
  } = {},
): ArticlePickerResult {
  const scope: ArticlePickerScope =
    options.scope === 'unread' ? 'unread' : 'saved';
  const maxMinutes =
    typeof options.maxMinutes === 'number' &&
    Number.isInteger(options.maxMinutes) &&
    options.maxMinutes > 0
      ? options.maxMinutes
      : undefined;
  const excludeId = options.excludeId?.trim() || '';
  const tagKey = normalizeArticleTagKey(options.tag ?? '');
  const now =
    typeof options.now === 'number' && Number.isFinite(options.now)
      ? options.now
      : Date.now();
  const random = options.random ?? Math.random;

  const matching = articles.filter((article) => {
    if (!article?.id) return false;
    if (excludeId && article.id === excludeId) return false;

    if (scope === 'saved') {
      if (article.saved !== true) return false;
      if (
        Boolean(article.hidden) ||
        Boolean(article.rejected) ||
        Boolean(article.thumbs_down) ||
        isArticleSnoozed(article.snoozed_until, now)
      ) {
        return false;
      }
      if (options.unread && article.read === true) return false;
    } else {
      if (article.read === true) return false;
      if (!matchesOfflineVisibility(article, { filter: 'visible', now })) {
        return false;
      }
    }

    if (options.inProgress && !isArticleInProgress(article)) {
      return false;
    }

    if (tagKey && !hasNormalizedArticleTag(article.user_tags, tagKey)) {
      return false;
    }

    if (maxMinutes !== undefined) {
      const minutes = article.reading_time_minutes;
      if (
        typeof minutes !== 'number' ||
        !Number.isFinite(minutes) ||
        minutes <= 0 ||
        minutes > maxMinutes
      ) {
        return false;
      }
    }

    return true;
  });

  if (matching.length === 0) {
    return { article: null, totalMatching: 0 };
  }

  const rawIndex = Math.floor(random() * matching.length);
  const index = Math.min(matching.length - 1, Math.max(0, rawIndex));
  return {
    article: matching[index] ?? null,
    totalMatching: matching.length,
  };
}

async function pickFromOfflineCache(
  options: PickRandomArticleOptions,
): Promise<PickRandomArticleOutcome> {
  const scope = options.scope === 'unread' ? 'unread' : 'saved';
  const candidates =
    options.cachedArticles ??
    (await getCachedArticles(options.userScope, {
      savedOnly: scope === 'saved',
      visibleOnly: scope === 'unread',
      unreadOnly: scope === 'unread' || Boolean(options.unread),
      inProgressOnly: Boolean(options.inProgress),
    }).catch(() => []));
  const picked = pickOfflineRandomArticle(candidates, options);
  return {
    ...picked,
    offlineFallback: true,
  };
}

function failedPick(): PickRandomArticleOutcome {
  return {
    article: null,
    totalMatching: 0,
    offlineFallback: false,
    error: 'Could not pick an article right now. Please try again.',
  };
}

// While online, an empty cache means the request failed, not that nothing matches.
async function pickCachedOrFail(
  options: PickRandomArticleOptions,
): Promise<PickRandomArticleOutcome> {
  const cached = await pickFromOfflineCache(options);
  return cached.article ? cached : failedPick();
}

export async function pickRandomArticle(
  options: PickRandomArticleOptions,
): Promise<PickRandomArticleOutcome> {
  const isOffline =
    Boolean(options.offline) ||
    (typeof navigator !== 'undefined' && navigator.onLine === false);
  if (isOffline) {
    return pickFromOfflineCache(options);
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const signal =
    typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(ARTICLE_PICKER_TIMEOUT_MS)
      : undefined;
  try {
    const response = await fetchFn(buildRandomArticleApiUrl(options), {
      signal,
    });
    if (response.status === 401) {
      markSessionExpired();
      return {
        article: null,
        totalMatching: 0,
        offlineFallback: false,
        error: 'Your session expired. Sign in again to pick an article.',
      };
    }
    if (!response.ok) {
      return isTransientHttpStatus(response.status)
        ? pickCachedOrFail(options)
        : failedPick();
    }
    clearSessionExpired();
    const payload = (await response.json()) as {
      article?: OfflineArticle | null;
      totalMatching?: unknown;
    };
    const article = payload.article ?? null;
    const totalMatching =
      typeof payload.totalMatching === 'number' &&
      Number.isFinite(payload.totalMatching) &&
      payload.totalMatching >= 0
        ? Math.floor(payload.totalMatching)
        : article
          ? 1
          : 0;
    return {
      article,
      totalMatching,
      offlineFallback: false,
    };
  } catch (err: unknown) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return pickFromOfflineCache(options);
    }
    // Firefox rejects a timed-out body read with AbortError, not TimeoutError.
    return signal?.aborted || isTransientNetworkError(err)
      ? pickCachedOrFail(options)
      : failedPick();
  }
}
