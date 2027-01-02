import { isArticleSnoozed } from '#lib/article-snooze.ts';
import { normalizeCategoryKey } from '#lib/category.ts';
import { isFeedSnoozed } from '#lib/feed-snooze.ts';
import { parseStoredKeywordSpotlights } from '#lib/utils/keyword-spotlights.ts';
import type {
  OfflineArticle,
  OfflineArticleSort,
  OfflineFeedFilter,
  OfflineGlobalSettings,
  OfflineHideReason,
  OfflineMutationType,
  OfflineReadingCheckpoint,
} from './types';

export type OfflineVisibilityFilter =
  'visible' | 'history' | 'searchable' | 'hidden' | 'rejected';

export type OfflineVisibilityOptions = {
  filter?: OfflineVisibilityFilter;
  category?: string | null;
  feedId?: string | null;
  showHidden?: boolean;
  now?: number;
};

export const DEFAULT_OFFLINE_GLOBAL_SETTINGS: OfflineGlobalSettings = {
  articleOpenMode: 'app',
  hideOnOpen: true,
  markReadOnScroll: false,
  defaultArticleSort: 'ranked',
  defaultFeedFilter: 'all',
  keywordSpotlights: [],
};

export function parseStoredHideOnOpen(
  value: string | number | boolean | null | undefined,
): boolean {
  if (value === undefined || value === null) {
    return DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return value === 'true' || value === '1';
}

export function parseStoredMarkReadOnScroll(
  value: string | number | boolean | null | undefined,
): boolean {
  if (value === undefined || value === null) {
    return DEFAULT_OFFLINE_GLOBAL_SETTINGS.markReadOnScroll;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return value === 'true' || value === '1';
}

export function parseStoredArticleSort(
  value: string | number | boolean | null | undefined,
): OfflineArticleSort {
  if (value === 'newest' || value === 'oldest' || value === 'ranked') {
    return value;
  }
  if (value === 'latest') return 'newest';
  return DEFAULT_OFFLINE_GLOBAL_SETTINGS.defaultArticleSort;
}

export function parseStoredFeedFilter(
  value: string | number | boolean | null | undefined,
): OfflineFeedFilter {
  return value === 'unread'
    ? 'unread'
    : DEFAULT_OFFLINE_GLOBAL_SETTINGS.defaultFeedFilter;
}

export function parseStoredKeywordSpotlightsSetting(value: unknown): string[] {
  if (Array.isArray(value)) {
    const rawLines = value
      .filter((item): item is string => typeof item === 'string')
      .join('\n');
    return parseStoredKeywordSpotlights(rawLines).terms;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const rawLines = parsed
          .filter((item): item is string => typeof item === 'string')
          .join('\n');
        return parseStoredKeywordSpotlights(rawLines).terms;
      }
      return [];
    } catch {
      return [];
    }
  }
  return [];
}

export interface OfflineFallbackDataCandidate {
  offlineFallback?: unknown;
  sessionId?: unknown;
  snapshotAt?: unknown;
}

export interface StaleOfflineFallbackOptions {
  isFallback: boolean;
  viewChanged?: boolean;
  hasLiveSnapshot?: boolean;
  recoveredCount?: number;
}

export function hasSyntheticOfflineFallback(
  ...sources: Array<
    OfflineFallbackDataCandidate | Record<string, unknown> | null | undefined
  >
): boolean {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const candidate = source as OfflineFallbackDataCandidate;
    if (candidate.offlineFallback === true) return true;
    if (candidate.sessionId === 'offline') return true;
    if (candidate.snapshotAt === 0) return true;
  }
  return false;
}

export function shouldIgnoreStaleOfflineFallback(
  options: StaleOfflineFallbackOptions,
): boolean;
export function shouldIgnoreStaleOfflineFallback(
  isFallback: boolean,
  hasLiveSnapshot?: boolean,
): boolean;
export function shouldIgnoreStaleOfflineFallback(
  optionsOrFallback: StaleOfflineFallbackOptions | boolean,
  hasLiveSnapshot?: boolean,
): boolean {
  if (typeof optionsOrFallback === 'boolean') {
    return (
      Boolean(optionsOrFallback) &&
      Boolean(hasLiveSnapshot) &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    );
  }
  if (!optionsOrFallback.isFallback || optionsOrFallback.viewChanged) {
    return false;
  }
  return (
    Boolean(optionsOrFallback.hasLiveSnapshot) ||
    (optionsOrFallback.recoveredCount ?? 0) > 0
  );
}

export function isValidOfflineHideReason(
  value: unknown,
): value is OfflineHideReason {
  return (
    value === 'preference_model' ||
    value === 'filter_rule' ||
    value === 'manual_hide' ||
    value === 'rejected' ||
    value === 'hide_on_open'
  );
}

export function resolveOfflineHideReason(article: {
  hide_reason?: OfflineHideReason | string | null;
  hide_on_open?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  hidden?: boolean | number | null;
}): OfflineHideReason | null {
  if (!article.hidden && !article.thumbs_down && !article.rejected) {
    return null;
  }
  if (article.thumbs_down || article.rejected) {
    return 'rejected';
  }
  if (isValidOfflineHideReason(article.hide_reason)) {
    return article.hide_reason;
  }
  if (article.hide_on_open) {
    return 'hide_on_open';
  }
  return 'manual_hide';
}

export function matchesOfflineVisibility(
  article: {
    feed_id?: string | null;
    hidden?: boolean | number | null;
    rejected?: boolean | number | null;
    thumbs_down?: boolean | number | null;
    feed_enabled?: boolean | number | null;
    feed_hide_globally?: boolean | number | null;
    snoozed_until?: number | null;
    feed_snoozed_until?: number | null;
    feed_category?: string | null;
    cleared_at?: number | null;
    saved?: boolean | number | null;
    read?: boolean | number | null;
    hide_on_open?: boolean | number | null;
    hide_reason?: OfflineHideReason | string | null;
  },
  filterOrOptions:
    OfflineVisibilityFilter | OfflineVisibilityOptions = 'visible',
): boolean {
  const filter =
    typeof filterOrOptions === 'string'
      ? filterOrOptions
      : (filterOrOptions.filter ?? 'visible');
  const categoryKey =
    typeof filterOrOptions === 'string'
      ? ''
      : normalizeCategoryKey(filterOrOptions.category);
  const targetFeedId =
    typeof filterOrOptions === 'object' &&
    typeof filterOrOptions.feedId === 'string'
      ? filterOrOptions.feedId.trim()
      : '';
  const showHidden =
    typeof filterOrOptions === 'object' && Boolean(filterOrOptions.showHidden);
  const nowMs =
    typeof filterOrOptions === 'object' &&
    typeof filterOrOptions.now === 'number' &&
    Number.isFinite(filterOrOptions.now)
      ? filterOrOptions.now
      : Date.now();
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.thumbs_down || article.rejected);
  const isRead = Boolean(article.read);
  if (article.cleared_at != null && !article.saved) return false;
  if (
    targetFeedId &&
    article.feed_id !== undefined &&
    article.feed_id !== targetFeedId
  ) {
    return false;
  }
  if (
    categoryKey &&
    article.feed_category !== undefined &&
    normalizeCategoryKey(article.feed_category) !== categoryKey
  ) {
    return false;
  }
  if (filter === 'hidden') return isHidden;
  if (filter === 'rejected') return isRejected;
  const isPureHideOnOpen =
    (Boolean(article.hide_on_open) || article.hide_reason === 'hide_on_open') &&
    article.hide_reason !== 'manual_hide' &&
    article.hide_reason !== 'preference_model' &&
    article.hide_reason !== 'filter_rule' &&
    article.hide_reason !== 'rejected';
  if (filter === 'history') {
    return isRead && !isRejected && (!isHidden || isPureHideOnOpen);
  }
  if (
    !targetFeedId &&
    (article.feed_enabled === false || article.feed_enabled === 0)
  ) {
    return false;
  }
  if (
    !targetFeedId &&
    !categoryKey &&
    (article.feed_hide_globally === true ||
      article.feed_hide_globally === 1 ||
      isFeedSnoozed(article.feed_snoozed_until, nowMs))
  ) {
    return false;
  }
  if (
    filter !== 'searchable' &&
    isArticleSnoozed(article.snoozed_until, nowMs)
  ) {
    return false;
  }
  if (showHidden) {
    return (
      isHidden &&
      !isRejected &&
      !isPureHideOnOpen &&
      article.hide_reason === 'preference_model'
    );
  }
  if (filter === 'searchable') {
    return !isRejected && (!isHidden || (isRead && isPureHideOnOpen));
  }
  return !isHidden && !isRejected;
}

export const IN_PROGRESS_MIN_RATIO = 0.05;
export const IN_PROGRESS_MAX_RATIO = 0.95;

export function isArticleInProgress(
  article: Pick<OfflineArticle, 'reading_progress_ratio'> | null | undefined,
): boolean {
  const ratio = article?.reading_progress_ratio;
  return (
    typeof ratio === 'number' &&
    Number.isFinite(ratio) &&
    ratio >= IN_PROGRESS_MIN_RATIO &&
    ratio < IN_PROGRESS_MAX_RATIO
  );
}

export type OfflineMutationGroup =
  'open' | 'read' | 'save' | 'hide' | 'thumbs_up' | 'reading_checkpoint';

export function offlineMutationGroup(
  type: OfflineMutationType,
): OfflineMutationGroup {
  if (type === 'open') return 'open';
  if (type === 'read' || type === 'unread') return 'read';
  if (type === 'save' || type === 'unsave') return 'save';
  if (type === 'reading_checkpoint') return 'reading_checkpoint';
  if (
    type === 'hide' ||
    type === 'unhide' ||
    type === 'restore' ||
    type === 'thumbs_down'
  ) {
    return 'hide';
  }
  return 'thumbs_up';
}

export function mutationDedupeKey(
  articleId: string,
  type: OfflineMutationType,
): string {
  return `${articleId}:${offlineMutationGroup(type)}`;
}

export function createOfflineId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

export function supersedesMutationType(
  incoming: OfflineMutationType,
  prior: OfflineMutationType,
): boolean {
  if (mutationDedupeKey('a', incoming) === mutationDedupeKey('a', prior)) {
    return true;
  }
  if (incoming === 'open') {
    return prior === 'read' || prior === 'unread';
  }
  if (prior === 'open') {
    return (
      incoming === 'unread' ||
      incoming === 'read' ||
      incoming === 'hide' ||
      incoming === 'unhide' ||
      incoming === 'restore' ||
      incoming === 'thumbs_down'
    );
  }
  if (incoming === 'boost') {
    return (
      prior === 'hide' ||
      prior === 'unhide' ||
      prior === 'restore' ||
      prior === 'thumbs_down'
    );
  }
  if (prior === 'boost') {
    return (
      incoming === 'hide' ||
      incoming === 'unhide' ||
      incoming === 'restore' ||
      incoming === 'thumbs_down'
    );
  }
  if (incoming === 'thumbs_down') {
    return prior === 'thumbs_up' || prior === 'unthumbs_up';
  }
  if (incoming === 'thumbs_up') {
    return prior === 'thumbs_down';
  }
  return false;
}

function stampHistoryCachedIfEligible(next: OfflineArticle): OfflineArticle {
  return !next.saved && matchesOfflineVisibility(next, 'history')
    ? { ...next, history_cached: true }
    : next;
}

function omitHideAttributionFields(article: OfflineArticle): OfflineArticle {
  const {
    matched_features: _droppedMatchedFeatures,
    filter_rule_match: _droppedFilterRuleMatch,
    filter_rule_type: _droppedFilterRuleType,
    filter_rule_scope: _droppedFilterRuleScope,
    ...rest
  } = article;
  void _droppedMatchedFeatures;
  void _droppedFilterRuleMatch;
  void _droppedFilterRuleType;
  void _droppedFilterRuleScope;
  return rest;
}

function clearHiddenAndRejectedFields(article: OfflineArticle): OfflineArticle {
  const rest = omitHideAttributionFields(article);
  return stampHistoryCachedIfEligible({
    ...rest,
    thumbs_down: false,
    rejected: false,
    hidden: false,
    hide_on_open: false,
    ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
  });
}

export function applyMutationToArticle(
  article: OfflineArticle,
  type: OfflineMutationType,
  options: {
    hideOnOpen?: boolean;
    timestamp?: number;
    checkpoint?: OfflineReadingCheckpoint;
  } = {},
): OfflineArticle {
  const timestamp = options.timestamp ?? Date.now();
  switch (type) {
    case 'open': {
      if (article.hidden || article.rejected || article.thumbs_down) {
        return article;
      }
      const hideOnOpen =
        options.hideOnOpen ?? DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen;
      const willAutoHide = Boolean(hideOnOpen && !article.saved);
      return {
        ...article,
        read: true,
        read_at: article.read_at ?? timestamp,
        history_cached: true,
        ...(willAutoHide
          ? {
              hidden: true,
              hide_on_open: true,
              hide_reason: 'hide_on_open',
            }
          : {}),
      };
    }
    case 'read':
      return {
        ...article,
        read: true,
        read_at: article.read_at ?? timestamp,
        history_cached: true,
      };
    case 'unread': {
      const clearOpenHide =
        (article.hide_on_open === true ||
          article.hide_reason === 'hide_on_open') &&
        article.hide_reason !== 'manual_hide' &&
        article.hide_reason !== 'preference_model' &&
        article.hide_reason !== 'filter_rule' &&
        article.hide_reason !== 'rejected' &&
        !article.thumbs_down &&
        !article.rejected &&
        article.cleared_at == null;
      return {
        ...article,
        read: false,
        read_at: null,
        history_cached: false,
        ...(clearOpenHide
          ? {
              hidden: false,
              hide_on_open: false,
              ...(article.hide_reason !== undefined
                ? { hide_reason: null }
                : {}),
            }
          : {}),
      };
    }
    case 'save':
      return { ...article, saved: true };
    case 'unsave': {
      const next = { ...article, saved: false };
      return matchesOfflineVisibility(next, 'history')
        ? { ...next, history_cached: true }
        : next;
    }
    case 'hide': {
      const rest = omitHideAttributionFields(article);
      return {
        ...rest,
        hidden: true,
        hide_on_open: false,
        history_cached: false,
        hide_reason:
          article.thumbs_down || article.rejected ? 'rejected' : 'manual_hide',
      };
    }
    case 'unhide':
      return clearHiddenAndRejectedFields(article);
    case 'thumbs_up': {
      const wasRejected = Boolean(article.thumbs_down || article.rejected);
      const next: OfflineArticle = {
        ...article,
        thumbs_up: true,
        ...(wasRejected && article.boosted !== undefined
          ? { boosted: false }
          : {}),
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: wasRejected ? false : article.hidden,
        ...(wasRejected
          ? article.hide_reason !== undefined
            ? { hide_reason: null }
            : {}
          : article.hide_reason === 'rejected'
            ? { hide_reason: article.hidden ? 'manual_hide' : null }
            : {}),
      };
      return stampHistoryCachedIfEligible(next);
    }
    case 'unthumbs_up':
      return {
        ...article,
        thumbs_up: false,
        ...(article.boosted !== undefined ? { boosted: false } : {}),
      };
    case 'boost':
      return clearHiddenAndRejectedFields({
        ...article,
        thumbs_up: true,
        ...(article.boosted !== undefined ? { boosted: true } : {}),
      });
    case 'thumbs_down': {
      const rest = omitHideAttributionFields(article);
      return {
        ...rest,
        thumbs_down: true,
        rejected: true,
        thumbs_up: false,
        ...(article.boosted !== undefined ? { boosted: false } : {}),
        hidden: true,
        hide_on_open: false,
        history_cached: false,
        hide_reason: 'rejected',
      };
    }
    case 'restore':
      return clearHiddenAndRejectedFields(article);
    case 'reading_checkpoint': {
      const checkpoint = options.checkpoint;
      if (!checkpoint) return article;
      const incomingUpdatedAt =
        typeof checkpoint.updatedAt === 'number' &&
        Number.isFinite(checkpoint.updatedAt) &&
        checkpoint.updatedAt > 0
          ? Math.floor(checkpoint.updatedAt)
          : timestamp;
      const existingUpdatedAt =
        typeof article.reading_checkpoint_updated_at === 'number' &&
        Number.isFinite(article.reading_checkpoint_updated_at)
          ? article.reading_checkpoint_updated_at
          : 0;
      if (existingUpdatedAt > incomingUpdatedAt) {
        return article;
      }
      return {
        ...article,
        reading_progress_ratio: checkpoint.ratio,
        reading_checkpoint_heading_id: checkpoint.headingId,
        reading_checkpoint_heading_text: checkpoint.headingText,
        reading_checkpoint_updated_at: incomingUpdatedAt,
      };
    }
  }
}
