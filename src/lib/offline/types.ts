import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';

/**
 * Versioned client-side storage contract for the authenticated offline reader.
 *
 * The scope is an opaque, stable account identifier supplied by the caller. It
 * must never be a session cookie or another short-lived credential.
 */
export const OFFLINE_DB_NAME = 'feed-me-maybe-offline';
export const OFFLINE_DB_VERSION = 1;
export const SNAPSHOT_ETAG_PREFIX = 'snapshot-etag:';
export const OFFLINE_CACHE_VERSION = 'v1';

export const DEFAULT_OFFLINE_LIMITS = {
  articles: 150,
  savedArticles: 100,
  historyArticles: 50,
  recoveryArticles: 100,
  digests: 8,
  articleBodyBytes: 12 * 1024 * 1024,
} as const;

export const OFFLINE_ARTICLE_IMAGE_CACHE_NAME =
  'feed-me-maybe-article-images-v1';
export const OFFLINE_ARTICLE_IMAGE_MAX_ENTRIES = 150;

export interface OfflineStorageEstimate {
  usageBytes: number | null;
  quotaBytes: number | null;
}

export interface OfflineStorageSummary {
  articleCount: number;
  unreadArticleCount: number;
  savedArticleCount: number;
  digestCount: number;
  imageCount: number | null;
  lastSnapshotAt: number | null;
  pendingOutboxCount: number;
  storageEstimate: OfflineStorageEstimate | null;
  limits: {
    articles: number;
    savedArticles: number;
    digests: number;
    images: number;
    articleBodyBytes: number;
  };
}

export type OfflineMutationType =
  | 'open'
  | 'read'
  | 'unread'
  | 'save'
  | 'unsave'
  | 'hide'
  | 'unhide'
  | 'thumbs_up'
  | 'unthumbs_up'
  | 'thumbs_down'
  | 'boost'
  | 'restore'
  | 'reading_checkpoint';

export interface OfflineReadingCheckpoint {
  ratio: number;
  headingId: string | null;
  headingText: string | null;
  updatedAt: number;
}

export interface OfflineGlobalSettings {
  articleOpenMode: string;
  hideOnOpen: boolean;
  markReadOnScroll: boolean;
  defaultArticleSort: OfflineArticleSort;
  defaultFeedFilter: OfflineFeedFilter;
  keywordSpotlights: string[];
}

export type OfflineMutationState =
  'pending' | 'processing' | 'blocked' | 'conflict';

export type OfflineJsonPrimitive = string | number | boolean | null;
export type OfflineJsonValue =
  | OfflineJsonPrimitive
  | OfflineJsonValue[]
  | { [key: string]: OfflineJsonValue };

export type OfflineHideReason =
  | 'preference_model'
  | 'filter_rule'
  | 'manual_hide'
  | 'rejected'
  | 'hide_on_open';

export type OfflineArticleSort = 'ranked' | 'newest' | 'oldest';
export type OfflineFeedFilter = 'all' | 'unread';

export interface OfflineArticle {
  id: string;
  url: string;
  archive_url?: string | null;
  external_url?: string | null;
  comments_url?: string | null;
  title: string;
  author?: string | null;
  summary?: string | null;
  ai_summary?: string | null;
  content?: string | null;
  body_origin?: string | null;
  image_url?: string | null;
  enclosure_url?: string | null;
  enclosure_type?: string | null;
  enclosure_kind?: string | null;
  enclosure_length?: number | null;
  enclosure_duration_seconds?: number | null;
  enclosure_chapters_url?: string | null;
  enclosure_chapters_type?: string | null;
  enclosure_transcript_url?: string | null;
  enclosure_transcript_type?: string | null;
  language?: string | null;
  categories?: string | null;
  user_tags?: string[];
  note?: string | null;
  note_updated_at?: string | null;
  published_at?: number | null;
  fetched_at?: number | null;
  snoozed_until?: number | null;
  updated_at?: number | null;
  feed_id?: string | null;
  feed_title?: string | null;
  feed_url?: string | null;
  feed_site_url?: string | null;
  feed_category?: string | null;
  feed_language?: string | null;
  feed_open_mode?: string | null;
  feed_default_sort?: OfflineArticleSort | null;
  feed_enabled?: boolean | number | null;
  feed_hide_globally?: boolean | number | null;
  feed_snoozed_until?: number | null;
  feed_audio_playback_rate?: number | null;
  feed_audio_skip_intro_secs?: number | null;
  feed_audio_skip_outro_secs?: number | null;
  cleared_at?: number | null;
  read?: boolean | null;
  read_at?: number | null;
  saved?: boolean | null;
  saved_at?: number | null;
  hidden?: boolean | null;
  hide_on_open?: boolean | null;
  history_cached?: boolean | null;
  rejected?: boolean | null;
  thumbs_up?: boolean | null;
  boosted?: boolean | null;
  thumbs_down?: boolean | null;
  hide_reason?: OfflineHideReason | null;
  matched_features?: AutoHideAttributionFeature[];
  filter_rule_match?: string | null;
  filter_rule_type?: 'block' | 'keep' | null;
  filter_rule_scope?: 'global' | 'feed' | null;
  state_changed_at?: number | null;
  heuristic_score?: number | null;
  combined_score?: number | null;
  offline_story_key?: string | null;
  offline_story_leader_id?: string | null;
  offline_base_rank_score?: number | null;
  offline_rank_score?: number | null;
  reading_time_minutes?: number | null;
  reading_progress_ratio?: number | null;
  reading_checkpoint_heading_id?: string | null;
  reading_checkpoint_heading_text?: string | null;
  reading_checkpoint_updated_at?: number | null;
  local_only?: boolean;
  syncedServerStateAt?: number | null;
}

export interface GetCachedArticlesOptions {
  savedOnly?: boolean;
  unreadOnly?: boolean;
  preserveReadIds?: readonly string[];
  inProgressOnly?: boolean;
  visibleOnly?: boolean;
  showHidden?: boolean;
  feedId?: string | null;
  category?: string | null;
  feedCategoryById?: Readonly<Record<string, string | null | undefined>>;
  sort?: OfflineArticleSort;
  limit?: number;
}

export interface OfflinePreBoostState {
  hidden: boolean;
  hide_on_open?: boolean | null;
  hide_reason?: OfflineHideReason | null;
  rejected?: boolean | null;
  thumbs_down: boolean;
}

export interface OfflineReplayedAfterState {
  read: boolean;
  readAt?: number | null;
  saved: boolean;
  savedAt?: number | null;
  hidden: boolean;
  thumbsUp: boolean;
  boosted?: boolean;
  thumbsDown: boolean;
  rejected?: boolean;
}

export interface CachedArticle extends OfflineArticle {
  cacheVersion: typeof OFFLINE_CACHE_VERSION;
  scope: string;
  key: string;
  cachedAt: number;
  updatedAt: number;
  syncedServerStateAt?: number | null;
  preBoostState?: OfflinePreBoostState | null;
  mirroredOutboxSequence?: number | null;
}

export interface CachedLayoutFeedItem {
  id: string;
  url?: string;
  site_url?: string | null;
  title: string;
  icon_url: string | null;
  category: string | null;
  enabled?: boolean | number;
  default_sort?: OfflineArticleSort | null;
  poll_suspended_reason?: string | null;
  last_http_status?: number | null;
  redirected_from_url?: string | null;
  error_count?: number;
  last_fetch_status?: string | null;
  last_fetch_at?: number | null;
  last_error?: string | null;
  unread_count: number;
  saved_count?: number;
  visible_count?: number;
}

export interface CachedLayoutFeedSummary {
  totalFeeds: number;
  pausedFeeds: number;
  feedCategories: string[];
  feeds?: CachedLayoutFeedItem[];
  globalSettings?: {
    articleOpenMode: string;
    hideOnOpen: boolean;
    markReadOnScroll?: boolean;
    defaultArticleSort?: OfflineArticleSort;
    defaultFeedFilter?: OfflineFeedFilter;
    keywordSpotlights?: string[];
  };
}

export interface ProtectedSavedState {
  protectedIds: Set<string>;
  unsavedIds: Set<string>;
  protectedArticles: CachedArticle[];
  protectedSavedArticles: CachedArticle[];
  pendingUnsaveIds: string[];
}

export interface OfflineDigest {
  id: string;
  generatedAt?: number | null;
  payload: OfflineJsonValue;
}

export interface CachedDigest extends OfflineDigest {
  cacheVersion: typeof OFFLINE_CACHE_VERSION;
  scope: string;
  key: string;
  cachedAt: number;
  updatedAt: number;
}

export interface OfflineMutation {
  id: string;
  idempotencyKey: string;
  scope: string;
  articleId: string;
  type: OfflineMutationType;
  checkpoint?: OfflineReadingCheckpoint;
  hideOnOpen?: boolean;
  visibleArticleIds?: string[];
  feedbackArticleIds?: string[];
  clearedRejection?: boolean;
  cancelledOpen?: boolean;
  dedupeKey: string;
  sequence: number;
  queuedAt: number;
  attempts: number;
  nextAttemptAt: number;
  state: OfflineMutationState;
  blockedStatus?: number;
  recoveredCheckpoint400?: boolean;
  processingAt?: number;
  lastError?: string;
}

export interface OfflineStorageLimits {
  articles?: number;
  savedArticles?: number;
  historyArticles?: number;
  recoveryArticles?: number;
  digests?: number;
  articleBodyBytes?: number;
}

export interface CacheArticlesOptions {
  supersededBy?: ReadonlyArray<{
    articleId: string;
    type: OfflineMutationType;
  }>;
}

export interface CacheSavedArticlesOptions extends OfflineStorageLimits {
  snapshotAt?: number | null;
  snapshotRevision?: number;
  offlineFallback?: boolean;
  serverStateAt?: number | null;
  savedArticleIds?: string[];
  stateLineageId?: string | null;
  stateHistoryAnchor?: string | null;
  stateAnchorPresent?: boolean | null;
  partial?: boolean;
  page?: number;
  totalPages?: number;
  totalArticles?: number;
  hasMore?: boolean;
}

export interface OfflineLibrarySnapshot {
  articles?: OfflineArticle[];
  savedArticles?: OfflineArticle[];
  savedArticleIds?: string[];
  historyArticles?: OfflineArticle[];
  recoveryArticles?: OfflineArticle[];
  digests?: OfflineDigest[];
  serverRevision?: number;
  snapshotAt?: number | null;
  offlineFallback?: boolean;
  sessionId?: string | null;
  serverStateAt?: number | null;
  stateLineageId?: string | null;
  stateHistoryAnchor?: string | null;
  stateAnchorPresent?: boolean | null;
}

export interface OfflineSyncStatus {
  needsSignIn: boolean;
  state: 'idle' | 'syncing' | 'offline' | 'retrying' | 'blocked';
  pendingCount: number;
  lastSyncedAt: number | null;
  nextAttemptAt: number | null;
  lastError: string | null;
}

export interface OfflineReplayResult {
  state: OfflineSyncStatus['state'];
  needsSignIn?: boolean;
  authBlocked?: boolean;
  rollbackDetected?: boolean;
  synced: number;
  retried: number;
  blocked: number;
  conflicts: number;
  remaining: number;
  nextAttemptAt: number | null;
  lastError: string | null;
}

export const OUTBOX_PROCESSING_LEASE_MS = 2 * 60 * 1000;
export const OUTBOX_RETRY_BASE_MS = 1_000;
export const OUTBOX_RETRY_MAX_MS = 5 * 60 * 1_000;
