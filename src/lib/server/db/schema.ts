import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  primaryKey,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { ACTIVE_PREFERENCE_HIDE } from './preference-hide.ts';

// ── Auth ──
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('admin'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
});

export const readTokens = sqliteTable(
  'read_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('admin'),
    name: text('name').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    scope: text('scope').notNull().default('feeds'),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    uniqueIndex('idx_read_tokens_hash').on(table.tokenHash),
    index('idx_read_tokens_created').on(sql`${table.createdAt} DESC`),
  ],
);

export const schemaMigrations = sqliteTable('schema_migrations', {
  version: integer('version').primaryKey(),
  name: text('name').notNull(),
  appliedAt: integer('applied_at', { mode: 'timestamp' }).notNull(),
});

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

// ── Feeds ──
export const feeds = sqliteTable(
  'feeds',
  {
    id: text('id').primaryKey(),
    url: text('url').notNull().unique(),
    title: text('title').default(''),
    customTitle: integer('custom_title', { mode: 'boolean' })
      .notNull()
      .default(false),
    description: text('description').default(''),
    siteUrl: text('site_url').default(''),
    blogrollUrl: text('blogroll_url'),
    category: text('category').default(''),
    iconUrl: text('icon_url').default(''),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    hideGlobally: integer('hide_globally', { mode: 'boolean' })
      .notNull()
      .default(false),
    snoozedUntil: integer('snoozed_until'),
    useProxy: integer('use_proxy', { mode: 'boolean' })
      .notNull()
      .default(false),
    fetchFullText: integer('fetch_full_text', { mode: 'boolean' })
      .notNull()
      .default(false),
    cssSelector: text('css_selector').default(''),
    authUsername: text('auth_username').default(''),
    authPassword: text('auth_password').default(''),
    cookieHeader: text('cookie_header').default(''),
    userAgent: text('user_agent').default(''),
    customHeaders: text('custom_headers').default(''),
    removeSelector: text('remove_selector').default(''),
    urlRewriteRules: text('url_rewrite_rules').default(''),
    blockRules: text('block_rules').default(''),
    keepRules: text('keep_rules').default(''),
    markReadRules: text('mark_read_rules').default(''),
    autoSaveRules: text('auto_save_rules').default(''),
    autoTagRules: text('auto_tag_rules').default(''),
    errorCount: integer('error_count').notNull().default(0),
    pollSuspendedReason: text('poll_suspended_reason'),
    lastHttpStatus: integer('last_http_status'),
    redirectedFromUrl: text('redirected_from_url'),
    lastFetchStatus: text('last_fetch_status').default('never'),
    lastFetchAt: integer('last_fetch_at', { mode: 'timestamp' }),
    lastError: text('last_error').default(''),
    etag: text('etag'),
    lastModifiedHeader: text('last_modified_header'),
    nextPageUrl: text('next_page_url'),
    nextPageOffset: integer('next_page_offset').notNull().default(0),
    pollIntervalMins: integer('poll_interval_mins').default(15),
    openMode: text('open_mode'), // null = use global, 'app', 'iframe', 'tab'
    defaultSort: text('default_sort'), // null = use global, 'ranked', 'newest', 'oldest'
    dedupStrategy: text('dedup_strategy').notNull().default('default'),
    autoMarkReadDays: integer('auto_mark_read_days'), // null = use global, 0 = never, 1..365 = days
    sourceType: text('source_type').default('rss'),
    sourceMetadata: text('source_metadata').default('{}'),
    webhookTokenPrefix: text('webhook_token_prefix'),
    webhookTokenHash: text('webhook_token_hash'),
    language: text('language'),
    lastChangedAt: integer('last_changed_at', { mode: 'timestamp' }),
    fetchCountSinceChange: integer('fetch_count_since_change').default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    uniqueIndex('idx_feeds_webhook_token_hash')
      .on(table.webhookTokenHash)
      .where(sql`${table.webhookTokenHash} IS NOT NULL`),
  ],
);

// ── Articles ──
export const articles = sqliteTable(
  'articles',
  {
    id: text('id').primaryKey(),
    feedId: text('feed_id')
      .notNull()
      .references(() => feeds.id, { onDelete: 'cascade' }),
    guid: text('guid').default(''),
    url: text('url').notNull(),
    title: text('title').notNull().default('Untitled'),
    normalizedTitle: text('normalized_title').notNull().default(''),
    storyKey: text('story_key').notNull().default(''),
    author: text('author').default(''),
    summary: text('summary').default(''),
    content: text('content').default(''),
    feedContent: text('feed_content').default(''),
    archiveContent: text('archive_content').default(''),
    archiveTitle: text('archive_title').default(''),
    archiveUrl: text('archive_url').default(''),
    bodyOrigin: text('body_origin').notNull().default(''),
    imageUrl: text('image_url').default(''),
    enclosureUrl: text('enclosure_url'),
    enclosureType: text('enclosure_type'),
    enclosureKind: text('enclosure_kind'),
    enclosureLength: integer('enclosure_length'),
    enclosureDurationSeconds: integer('enclosure_duration_seconds'),
    enclosureChaptersUrl: text('enclosure_chapters_url'),
    enclosureChaptersType: text('enclosure_chapters_type'),
    externalUrl: text('external_url').default(''),
    commentsUrl: text('comments_url').default(''),
    language: text('language'),
    categories: text('categories').default(''), // JSON array of category strings
    publishedAt: integer('published_at', { mode: 'timestamp' }),
    fetchedAt: integer('fetched_at', { mode: 'timestamp' }).notNull(),
    read: integer('read', { mode: 'boolean' }).notNull().default(false),
    readAt: integer('read_at', { mode: 'timestamp' }),
    saved: integer('saved', { mode: 'boolean' }).notNull().default(false),
    savedAt: integer('saved_at', { mode: 'timestamp' }),
    hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
    hiddenAt: integer('hidden_at', { mode: 'timestamp' }),
    clearedAt: integer('cleared_at', { mode: 'timestamp' }),
    snoozedUntil: integer('snoozed_until'),
    thumbsUp: integer('thumbs_up', { mode: 'boolean' })
      .notNull()
      .default(false),
    boosted: integer('boosted', { mode: 'boolean' }).notNull().default(false),
    thumbsDown: integer('thumbs_down', { mode: 'boolean' })
      .notNull()
      .default(false),
    rejected: integer('rejected', { mode: 'boolean' }).notNull().default(false),
    rejectedAt: integer('rejected_at', { mode: 'timestamp' }),
    stateVersion: integer('state_version').notNull().default(0),
    heuristicScore: real('heuristic_score').default(0),
    jevScore: real('jev_score'),
    jevProcessedAt: integer('jev_processed_at', { mode: 'timestamp' }),
    jevError: text('jev_error').notNull().default(''),
    combinedScore: real('combined_score').default(0),
    rankingRefreshedAt: integer('ranking_refreshed_at', { mode: 'timestamp' }),
    readingTimeMinutes: integer('reading_time_minutes'),
    readingProgressRatio: real('reading_progress_ratio'),
    readingCheckpointHeadingId: text('reading_checkpoint_heading_id'),
    readingCheckpointHeadingText: text('reading_checkpoint_heading_text'),
    readingCheckpointUpdatedAt: integer('reading_checkpoint_updated_at', {
      mode: 'timestamp',
    }),
    contentUpdatedAt: integer('content_updated_at', { mode: 'timestamp' }),
    revisionCount: integer('revision_count').notNull().default(0),
    note: text('note').notNull().default(''),
    noteUpdatedAt: text('note_updated_at'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => {
    const visibleRankExpr = sql`CASE WHEN ${table.combinedScore} IS NOT NULL AND ${table.combinedScore} != 0 THEN ${table.combinedScore} WHEN ${table.heuristicScore} IS NOT NULL THEN ${table.heuristicScore} ELSE 0 END DESC`;
    const visibleOrderExpr = sql`CASE WHEN ${table.publishedAt} IS NOT NULL THEN ${table.publishedAt} ELSE ${table.fetchedAt} END DESC`;
    const savedOrderExpr = sql`CASE WHEN ${table.savedAt} IS NOT NULL THEN ${table.savedAt} WHEN ${table.updatedAt} IS NOT NULL THEN ${table.updatedAt} ELSE ${table.fetchedAt} END DESC`;
    const readOrderExpr = sql`CASE WHEN ${table.readAt} IS NOT NULL THEN ${table.readAt} WHEN ${table.updatedAt} IS NOT NULL THEN ${table.updatedAt} ELSE ${table.fetchedAt} END DESC`;
    const recoveryOrderExpr = sql`CASE WHEN ${table.hiddenAt} IS NOT NULL THEN ${table.hiddenAt} WHEN ${table.rejectedAt} IS NOT NULL THEN ${table.rejectedAt} ELSE ${table.fetchedAt} END DESC`;
    const effectivePublicationExpr = sql`CASE WHEN ${table.publishedAt} IS NOT NULL THEN ${table.publishedAt} ELSE ${table.fetchedAt} END`;
    const savedWatermarkTs = sql`(CASE WHEN ${table.savedAt} IS NOT NULL THEN ${table.savedAt} ELSE 0 END)`;
    const savedFallbackWatermarkTs = sql`(CASE WHEN ${table.saved} = 1 THEN CASE WHEN ${table.savedAt} IS NOT NULL THEN ${table.savedAt} WHEN ${table.createdAt} IS NOT NULL THEN ${table.createdAt} WHEN ${table.fetchedAt} IS NOT NULL THEN ${table.fetchedAt} ELSE 0 END ELSE 0 END)`;
    const rejectedWatermarkTs = sql`(CASE WHEN ${table.rejectedAt} IS NOT NULL THEN ${table.rejectedAt} ELSE 0 END)`;
    const unclearedReadWatermarkTs = sql`(CASE WHEN ${table.clearedAt} IS NULL AND ${table.readAt} IS NOT NULL THEN ${table.readAt} ELSE 0 END)`;
    const maxSavedWatermarkPair = sql`(CASE WHEN ${savedWatermarkTs} >= ${savedFallbackWatermarkTs} THEN ${savedWatermarkTs} ELSE ${savedFallbackWatermarkTs} END)`;
    const maxReadRejectWatermarkPair = sql`(CASE WHEN ${rejectedWatermarkTs} >= ${unclearedReadWatermarkTs} THEN ${rejectedWatermarkTs} ELSE ${unclearedReadWatermarkTs} END)`;
    const stateWatermarkExpr = sql`CASE WHEN ${maxSavedWatermarkPair} >= ${maxReadRejectWatermarkPair} THEN ${maxSavedWatermarkPair} ELSE ${maxReadRejectWatermarkPair} END DESC`;
    return [
      index('idx_articles_feed_stats').on(
        table.feedId,
        table.publishedAt,
        table.fetchedAt,
        table.read,
        table.hidden,
        table.rejected,
        table.thumbsDown,
        table.clearedAt,
        table.id,
      ),
      index('idx_articles_feed_snoozed')
        .on(
          table.feedId,
          table.snoozedUntil,
          table.read,
          table.hidden,
          table.rejected,
          table.thumbsDown,
          table.clearedAt,
        )
        .where(sql`${table.snoozedUntil} IS NOT NULL`),
      index('idx_articles_jev_errors')
        .on(sql`${table.jevProcessedAt} DESC`, sql`${table.id} DESC`)
        .where(sql`${table.jevError} != ''`),
      index('idx_articles_published_at').on(sql`${table.publishedAt} DESC`),
      index('idx_articles_visible_rank')
        .on(visibleRankExpr, sql`${table.publishedAt} DESC`)
        .where(sql`${table.hidden} = 0`),
      index('idx_articles_feed_visible_rank')
        .on(
          table.feedId,
          table.read,
          visibleRankExpr,
          sql`${table.publishedAt} DESC`,
        )
        .where(sql`${table.hidden} = 0`),
      index('idx_articles_saved_published')
        .on(sql`${table.publishedAt} DESC`)
        .where(sql`${table.saved} = 1`),
      index('idx_articles_saved_order')
        .on(savedOrderExpr, sql`${table.id} DESC`)
        .where(sql`${table.saved} = 1`),
      index('idx_articles_saved_in_progress_order')
        .on(savedOrderExpr, sql`${table.id} DESC`)
        .where(
          sql`${table.saved} = 1 AND ${table.readingProgressRatio} >= 0.05 AND ${table.readingProgressRatio} < 0.95`,
        ),
      index('idx_articles_read_order')
        .on(table.read, readOrderExpr, sql`${table.id} DESC`)
        .where(sql`${table.read} = 1`),
      index('idx_articles_effective_publication').on(effectivePublicationExpr),
      index('idx_articles_visible_order')
        .on(visibleOrderExpr, sql`${table.id} DESC`)
        .where(sql`${table.hidden} = 0`),
      index('idx_articles_feed_visible_order')
        .on(table.feedId, visibleOrderExpr, sql`${table.id} DESC`)
        .where(sql`${table.hidden} = 0`),
      index('idx_articles_feed_hidden_order')
        .on(table.feedId, visibleOrderExpr, sql`${table.id} DESC`)
        .where(
          sql`${table.hidden} = 1 AND ${table.clearedAt} IS NULL
            AND COALESCE(${table.rejected}, 0) = 0 AND COALESCE(${table.thumbsDown}, 0) = 0`,
        ),
      index('idx_articles_search_counts')
        .on(
          table.read,
          table.hidden,
          table.rejected,
          table.thumbsDown,
          table.saved,
          table.feedId,
          effectivePublicationExpr,
          table.categories,
          table.id,
        )
        .where(sql`${table.read} = 0`),
      uniqueIndex('idx_articles_feed_url_noguid')
        .on(table.feedId, table.url, sql`LOWER(TRIM(${table.title}))`)
        .where(sql`${table.guid} IS NULL OR ${table.guid} = ''`),
      index('idx_articles_feed_url_lookup').on(table.feedId, table.url),
      index('idx_articles_url').on(table.url),
      index('idx_articles_external_url')
        .on(table.externalUrl)
        .where(
          sql`${table.externalUrl} IS NOT NULL AND ${table.externalUrl} != ''`,
        ),
      index('idx_articles_canonical_url').on(table.storyKey, table.id),
      index('idx_articles_normalized_title').on(table.normalizedTitle),
      index('idx_articles_jev_backfill')
        .on(table.fetchedAt, table.id)
        .where(sql`${table.jevScore} IS NULL`),
      index('idx_articles_ai_unread_backfill')
        .on(table.feedId, sql`${table.fetchedAt} DESC`, sql`${table.id} DESC`)
        .where(
          sql`${table.clearedAt} IS NULL AND ${table.read} = 0 AND ${table.hidden} = 0 AND ${table.rejected} = 0 AND ${table.thumbsDown} = 0 AND ${table.saved} = 0`,
        ),
      index('idx_articles_jev_feed_backfill')
        .on(table.feedId, sql`${table.fetchedAt} DESC`, sql`${table.id} DESC`)
        .where(
          sql`${table.jevScore} IS NULL AND ${table.clearedAt} IS NULL AND ${table.hidden} = 0 AND ${table.rejected} = 0 AND ${table.thumbsDown} = 0`,
        ),
      index('idx_articles_jev_recent_scored')
        .on(table.fetchedAt, table.id)
        .where(sql`${table.jevScore} IS NOT NULL`),
      index('idx_articles_unread_visible_fetched')
        .on(sql`${table.fetchedAt} DESC`, sql`${table.id} DESC`)
        .where(
          sql`${table.clearedAt} IS NULL AND ${table.read} = 0 AND ${table.hidden} = 0 AND ${table.rejected} = 0 AND ${table.thumbsDown} = 0`,
        ),
      index('idx_articles_hidden_recency')
        .on(table.fetchedAt)
        .where(sql`${table.hidden} = 1`),
      index('idx_articles_recovery_order')
        .on(recoveryOrderExpr, sql`${table.id} DESC`)
        .where(
          sql`${table.hidden} = 1 OR ${table.rejected} = 1 OR ${table.thumbsDown} = 1`,
        ),
      index('idx_articles_feed_recovery_order')
        .on(table.feedId, recoveryOrderExpr, sql`${table.id} DESC`)
        .where(
          sql`${table.hidden} = 1 OR ${table.rejected} = 1 OR ${table.thumbsDown} = 1`,
        ),
      index('idx_articles_feed_recovery_uncleared_order')
        .on(table.feedId, recoveryOrderExpr, sql`${table.id} DESC`)
        .where(
          sql`${table.clearedAt} IS NULL AND (${table.hidden} = 1 OR ${table.rejected} = 1 OR ${table.thumbsDown} = 1)`,
        ),
      index('idx_articles_recovery_uncleared_order')
        .on(recoveryOrderExpr, sql`${table.id} DESC`)
        .where(
          sql`${table.clearedAt} IS NULL AND (${table.hidden} = 1 OR ${table.rejected} = 1 OR ${table.thumbsDown} = 1)`,
        ),
      index('idx_articles_state_watermark')
        .on(stateWatermarkExpr)
        .where(
          sql`${table.saved} = 1 OR ${table.savedAt} IS NOT NULL OR ${table.rejectedAt} IS NOT NULL OR (${table.clearedAt} IS NULL AND ${table.readAt} IS NOT NULL)`,
        ),
    ];
  },
);

// ── Article Highlights ──
export const articleHighlights = sqliteTable(
  'article_highlights',
  {
    id: text('id').primaryKey(),
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    quoteText: text('quote_text').notNull(),
    prefixText: text('prefix_text').notNull().default(''),
    suffixText: text('suffix_text').notNull().default(''),
    note: text('note').notNull().default(''),
    bodyOrigin: text('body_origin').notNull().default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
    reviewCount: integer('review_count').notNull().default(0),
    reviewIntervalDays: integer('review_interval_days').notNull().default(1),
    lastReviewedAt: integer('last_reviewed_at', { mode: 'timestamp' }),
    nextReviewAt: integer('next_review_at', { mode: 'timestamp' }),
    reviewMuted: integer('review_muted', { mode: 'boolean' })
      .notNull()
      .default(false),
  },
  (table) => [
    index('idx_article_highlights_article_created').on(
      table.articleId,
      table.createdAt,
    ),
    index('idx_article_highlights_created_id').on(
      sql`${table.createdAt} DESC`,
      sql`${table.id} DESC`,
    ),
    index('idx_article_highlights_due_review')
      .on(table.nextReviewAt, table.createdAt, table.id)
      .where(sql`${table.reviewMuted} = 0`),
  ],
);

// ── Article Score History ──
export const articleScoreHistory = sqliteTable(
  'article_score_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    beforeScore: real('before_score').notNull(),
    afterScore: real('after_score').notNull(),
    baseWatermark: integer('base_watermark').notNull().default(0),
    reason: text('reason').notNull().default(''),
    triggerArticleId: text('trigger_article_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_article_score_history_lookup').on(
      table.articleId,
      table.id,
      table.beforeScore,
    ),
    index('idx_article_score_history_trigger_open')
      .on(table.triggerArticleId, table.id)
      .where(sql`${table.triggerArticleId} IS NOT NULL`),
    index('idx_article_score_history_created_at').on(table.createdAt),
  ],
);

// ── Article AI Metadata ──
export const articleAiMetadata = sqliteTable(
  'article_ai_metadata',
  {
    id: text('id').primaryKey(),
    articleId: text('article_id')
      .notNull()
      .unique()
      .references(() => articles.id, { onDelete: 'cascade' }),
    summary: text('summary').default(''),
    topics: text('topics').default('[]'), // JSON array
    entities: text('entities').default('[]'), // JSON array
    contentType: text('content_type').default(''),
    aiRelevanceScore: real('ai_relevance_score').default(0),
    noveltyScore: real('novelty_score').default(0),
    qualityScore: real('quality_score').default(0),
    likelyUserInterest: text('likely_user_interest').default(''),
    signals: text('signals').default('[]'),
    explanation: text('explanation').default(''),
    providerId: text('provider_id').notNull().default(''),
    modelId: text('model_id').notNull().default(''),
    customBaseUrl: text('custom_base_url').notNull().default(''),
    analysisStatus: text('analysis_status').notNull().default('pending'),
    analysisError: text('analysis_error').notNull().default(''),
    processedAt: integer('processed_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_article_ai_metadata_status_recency').on(
      table.analysisStatus,
      sql`CASE WHEN ${table.processedAt} IS NOT NULL THEN ${table.processedAt} ELSE ${table.createdAt} END DESC`,
    ),
  ],
);

export const articleStateHistory = sqliteTable(
  'article_state_history',
  {
    id: text('id').primaryKey(),
    operationId: text('operation_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    action: text('action').notNull(),
    beforeState: text('before_state').notNull().default('{}'),
    afterState: text('after_state').notNull().default('{}'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    undoneAt: integer('undone_at', { mode: 'timestamp' }),
  },
  (table) => [
    index('idx_article_state_history_operation').on(table.operationId),
    index('idx_article_state_history_article').on(
      table.articleId,
      table.createdAt,
    ),
    uniqueIndex('idx_article_state_history_idempotency').on(
      table.idempotencyKey,
      table.articleId,
    ),
    index('idx_article_state_history_watermark').on(
      sql`CASE WHEN (CASE WHEN ${table.undoneAt} IS NOT NULL THEN ${table.undoneAt} ELSE 0 END) > (CASE WHEN ${table.createdAt} IS NOT NULL THEN ${table.createdAt} ELSE 0 END) THEN (CASE WHEN ${table.undoneAt} IS NOT NULL THEN ${table.undoneAt} ELSE 0 END) ELSE (CASE WHEN ${table.createdAt} IS NOT NULL THEN ${table.createdAt} ELSE 0 END) END DESC`,
    ),
  ],
);

export const savedSearches = sqliteTable(
  'saved_searches',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    query: text('query').notNull().default(''),
    description: text('description').default(''),
    sort: text('sort').notNull().default('relevance'),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_saved_searches_updated').on(table.updatedAt),
    index('idx_saved_searches_pinned_order').on(
      sql`${table.pinned} DESC`,
      sql`lower(${table.name}) ASC`,
      sql`${table.updatedAt} DESC`,
      table.id,
      table.name,
      table.query,
      table.description,
      table.sort,
      table.createdAt,
    ),
  ],
);

// ── Feed Fetch Logs ──
export const feedFetchLogs = sqliteTable(
  'feed_fetch_logs',
  {
    id: text('id').primaryKey(),
    feedId: text('feed_id')
      .notNull()
      .references(() => feeds.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'), // pending, fetching, success, error
    articlesFound: integer('articles_found').default(0),
    articlesNew: integer('articles_new').default(0),
    errorMessage: text('error_message').default(''),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_fetch_logs_feed_id').on(table.feedId),
    index('idx_fetch_logs_feed_created').on(
      table.feedId,
      sql`${table.createdAt} DESC`,
    ),
    index('idx_fetch_logs_status').on(table.status),
    index('idx_fetch_logs_prunable_created')
      .on(table.createdAt)
      .where(sql`${table.status} NOT IN ('pending', 'fetching')`),
    index('idx_fetch_logs_feed_success_completed')
      .on(table.feedId, sql`${table.completedAt} DESC`)
      .where(sql`${table.status} = 'success'`),
  ],
);

// ── Jobs ──
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    type: text('type').notNull(), // feed_fetch, article_crawl, ai_process, jev_process, memory_summarize, webhook_deliver
    status: text('status').notNull().default('queued'), // queued, processing, completed, failed
    payload: text('payload').default('{}'), // JSON
    result: text('result').default('{}'), // JSON
    errorMessage: text('error_message').default(''),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    scheduledAt: integer('scheduled_at', { mode: 'timestamp' }),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => {
    const jobArticleIdExpr = sql`CASE WHEN json_valid(${table.payload}) = 1 THEN ${table.payload} ->> '$.articleId' END`;
    const jobFeedIdExpr = sql`CASE WHEN json_valid(${table.payload}) = 1 THEN ${table.payload} ->> '$.feedId' END`;
    const jobDeliveryIdExpr = sql`CASE WHEN json_valid(${table.payload}) = 1 THEN ${table.payload} ->> '$.deliveryId' END`;
    const jobWebhookIdExpr = sql`CASE WHEN json_valid(${table.payload}) = 1 THEN ${table.payload} ->> '$.webhookId' END`;
    return [
      index('idx_jobs_status').on(table.status, table.scheduledAt),
      index('idx_jobs_jev_article_id')
        .on(jobArticleIdExpr)
        .where(sql`${table.type} = 'jev_process'`),
      index('idx_jobs_active_type_status')
        .on(table.type, table.status)
        .where(sql`${table.status} IN ('queued', 'processing')`),
      index('idx_jobs_article_lookup').on(
        table.type,
        jobArticleIdExpr,
        table.status,
      ),
      index('idx_jobs_active_article_lookup')
        .on(table.type, jobArticleIdExpr, table.status, table.createdAt)
        .where(sql`${table.status} IN ('queued', 'processing')`),
      index('idx_jobs_active_feed_lookup')
        .on(table.type, jobFeedIdExpr, table.status, table.createdAt)
        .where(sql`${table.status} IN ('queued', 'processing')`),
      index('idx_jobs_active_delivery_lookup')
        .on(table.type, jobDeliveryIdExpr, table.status, table.createdAt)
        .where(sql`${table.status} IN ('queued', 'processing')`),
      index('idx_jobs_active_webhook_lookup')
        .on(table.type, jobWebhookIdExpr, table.status, table.createdAt)
        .where(sql`${table.status} IN ('queued', 'processing')`),
      index('idx_jobs_queue_claim')
        .on(table.status, table.scheduledAt, table.createdAt)
        .where(sql`${table.status} = 'queued'`),
      index('idx_jobs_queued_next_due')
        .on(
          sql`CASE WHEN ${table.scheduledAt} IS NOT NULL THEN ${table.scheduledAt} ELSE ${table.createdAt} END`,
        )
        .where(sql`${table.status} = 'queued'`),
      index('idx_jobs_processing_lease')
        .on(table.startedAt)
        .where(
          sql`${table.status} = 'processing' AND ${table.startedAt} IS NOT NULL`,
        ),
      index('idx_jobs_feed_latest').on(
        table.type,
        jobFeedIdExpr,
        sql`${table.createdAt} DESC`,
      ),
      index('idx_jobs_prunable_completed')
        .on(table.status, table.completedAt)
        .where(
          sql`${table.type} IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver', 'jev_process') AND ${table.status} IN ('completed', 'failed')`,
        ),
    ];
  },
);

// ── User Interactions ──
export const userInteractions = sqliteTable(
  'user_interactions',
  {
    id: text('id').primaryKey(),
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    interactionType: text('interaction_type').notNull(), // read, hide, save, thumbs_up, thumbs_down, boost
    timestamp: integer('timestamp', { mode: 'timestamp' }).notNull(),
    metadata: text('metadata').default('{}'), // JSON for extra data
  },
  (table) => {
    const visibilityTypePredicate = sql`(${table.interactionType} = 'hide' OR ${table.interactionType} = 'unhide' OR ${table.interactionType} = 'restore' OR ${table.interactionType} = 'unreject' OR ${table.interactionType} = 'boost')`;
    const activeUndonePredicate = sql`CASE WHEN json_valid(${table.metadata}) = 1 AND (${table.metadata} ->> '$.undone_at') IS NOT NULL THEN (${table.metadata} ->> '$.undone_at') ELSE 0 END = 0`;
    const manualInteractionPredicate = sql`CASE WHEN json_valid(${table.metadata}) = 1 AND (${table.metadata} ->> '$.auto') IS NOT NULL THEN (${table.metadata} ->> '$.auto') ELSE 0 END = 0`;
    const manualHidePredicate = sql`(${table.interactionType} != 'hide' OR ${manualInteractionPredicate})`;
    return [
      index('idx_interactions_article').on(table.articleId),
      index('idx_user_interactions_type_article').on(
        table.interactionType,
        table.articleId,
      ),
      index('idx_interactions_preference_hide')
        .on(table.articleId)
        .where(sql.raw(ACTIVE_PREFERENCE_HIDE)),
      index('idx_user_interactions_visibility_active')
        .on(table.articleId, sql`${table.timestamp} DESC`)
        .where(sql`${visibilityTypePredicate} AND ${activeUndonePredicate}`),
      index('idx_user_interactions_visibility_manual')
        .on(table.articleId, sql`${table.timestamp} DESC`)
        .where(
          sql`${visibilityTypePredicate} AND ${manualHidePredicate} AND ${activeUndonePredicate}`,
        ),
      index('idx_user_interactions_manual_watermark')
        .on(sql`${table.timestamp} DESC`)
        .where(manualInteractionPredicate),
    ];
  },
);

// ── User Preference Memory ──
export const userPreferenceMemory = sqliteTable(
  'user_preference_memory',
  {
    id: text('id').primaryKey(),
    label: text('label').notNull(),
    type: text('type').notNull(), // topic, entity, signal, author, content_type, negative_filter
    polarity: text('polarity').notNull().default('positive'), // positive, negative
    strength: real('strength').notNull().default(0.5),
    rawMass: real('raw_mass'),
    evidenceMass: real('evidence_mass'),
    evidenceCount: integer('evidence_count').notNull().default(1),
    lastReinforced: integer('last_reinforced', { mode: 'timestamp' }).notNull(),
    explanation: text('explanation').default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_pref_type_label').on(table.type, table.label),
    index('idx_pref_last_reinforced').on(table.lastReinforced),
  ],
);

export const userPreferenceMemoryArchive = sqliteTable(
  'user_preference_memory_archive',
  {
    originalId: text('original_id').primaryKey(),
    label: text('label').notNull(),
    type: text('type').notNull(),
    polarity: text('polarity').notNull(),
    strength: real('strength').notNull(),
    rawMass: real('raw_mass'),
    evidenceMass: real('evidence_mass'),
    evidenceCount: integer('evidence_count').notNull(),
    lastReinforced: integer('last_reinforced', { mode: 'timestamp' }).notNull(),
    explanation: text('explanation').default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    archiveReason: text('archive_reason').notNull(),
    archivedAt: integer('archived_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [index('idx_pref_archive_archived_at').on(table.archivedAt)],
);

export const providerConfigs = sqliteTable('provider_configs', {
  id: text('id').primaryKey(),
  providerId: text('provider_id').notNull(),
  modelId: text('model_id').notNull(),
  apiKeyEncrypted: text('api_key_encrypted').default(''),
  apiKeyNonce: text('api_key_nonce').default(''),
  customBaseUrl: text('custom_base_url'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const rankingRefreshQueue = sqliteTable(
  'ranking_refresh_queue',
  {
    articleId: text('article_id')
      .primaryKey()
      .references(() => articles.id, { onDelete: 'cascade' }),
    requestedRevision: integer('requested_revision').notNull(),
    heuristicRevision: integer('heuristic_revision'),
    notBefore: integer('not_before', { mode: 'timestamp' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_ranking_refresh_due').on(table.notBefore, table.createdAt),
  ],
);

// ── Webhooks ──
export const webhooks = sqliteTable('webhooks', {
  id: text('id').primaryKey(),
  url: text('url').notNull(),
  name: text('name').notNull(),
  preset: text('preset').notNull().default('json'),
  secret: text('secret'), // signing secret
  headers: text('headers'), // encrypted custom headers JSON
  events: text('events').notNull().default('[]'), // JSON array of event types
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const webhookDeliveries = sqliteTable(
  'webhook_deliveries',
  {
    id: text('id').primaryKey(),
    webhookId: text('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    jobId: text('job_id'),
    eventType: text('event_type').notNull(),
    payload: text('payload').notNull().default('{}'),
    status: text('status').notNull().default('queued'), // queued, processing, retrying, delivered, failed
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(4),
    responseStatus: integer('response_status'),
    durationMs: integer('duration_ms'),
    errorMessage: text('error_message').notNull().default(''),
    nextRetryAt: integer('next_retry_at', { mode: 'timestamp' }),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_webhook_deliveries_webhook_created').on(
      table.webhookId,
      sql`${table.createdAt} DESC`,
    ),
    index('idx_webhook_deliveries_webhook_activity').on(
      table.webhookId,
      sql`${table.updatedAt} DESC`,
      sql`${table.createdAt} DESC`,
    ),
    index('idx_webhook_deliveries_webhook_status_updated').on(
      table.webhookId,
      table.status,
      sql`${table.updatedAt} DESC`,
    ),
    index('idx_webhook_deliveries_completed')
      .on(
        sql`CASE WHEN ${table.completedAt} IS NOT NULL THEN ${table.completedAt} WHEN ${table.updatedAt} IS NOT NULL THEN ${table.updatedAt} ELSE ${table.createdAt} END`,
      )
      .where(sql`${table.status} IN ('delivered', 'failed')`),
  ],
);

export const appErrorLogs = sqliteTable(
  'app_error_logs',
  {
    id: text('id').primaryKey(),
    source: text('source').notNull(),
    message: text('message').notNull(),
    details: text('details').default('{}'),
    path: text('path').default(''),
    method: text('method').default(''),
    stack: text('stack').default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_app_error_logs_created').on(table.createdAt),
    index('idx_app_error_logs_source_created').on(
      table.source,
      sql`${table.createdAt} DESC`,
    ),
  ],
);

export const articleTags = sqliteTable(
  'article_tags',
  {
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    tag: text('tag').notNull(),
    normalizedTag: text('normalized_tag').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.articleId, table.normalizedTag] }),
    index('idx_article_tags_normalized_article').on(
      table.normalizedTag,
      table.articleId,
    ),
  ],
);

export const articleRevisions = sqliteTable(
  'article_revisions',
  {
    id: text('id').primaryKey(),
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default(''),
    summary: text('summary').notNull().default(''),
    content: text('content').notNull().default(''),
    capturedAt: integer('captured_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_article_revisions_article_captured').on(
      table.articleId,
      table.capturedAt,
    ),
  ],
);

// ── OPML Subscriptions ──
export const opmlSubscriptions = sqliteTable(
  'opml_subscriptions',
  {
    id: text('id').primaryKey(),
    url: text('url').notNull().unique(),
    title: text('title').default(''),
    category: text('category').default(''),
    lastSyncedAt: integer('last_synced_at', { mode: 'timestamp' }),
    etag: text('etag'),
    lastModified: text('last_modified'),
    lastError: text('last_error').default(''),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    index('idx_opml_subscriptions_enabled_synced').on(
      table.enabled,
      table.lastSyncedAt,
    ),
  ],
);

// ── Article Translations ──
export const articleTranslations = sqliteTable(
  'article_translations',
  {
    id: text('id').primaryKey(),
    articleId: text('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    targetLang: text('target_lang').notNull(),
    contentHash: text('content_hash').notNull(),
    sourceLang: text('source_lang'),
    translatedTitle: text('translated_title').notNull(),
    translatedHtml: text('translated_html').notNull(),
    model: text('model').notNull().default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    uniqueIndex('idx_article_translations_unique').on(
      table.articleId,
      table.targetLang,
      table.contentHash,
    ),
    index('idx_article_translations_article_lang').on(
      table.articleId,
      table.targetLang,
      sql`${table.updatedAt} DESC`,
    ),
  ],
);
