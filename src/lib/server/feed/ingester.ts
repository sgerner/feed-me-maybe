import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  normalizeDedupStrategy,
  type DedupStrategy,
} from '#lib/constants/dedup-strategies.ts';
import {
  hasTrackedPromptSnapshot,
  refreshTrackedPromptSnapshotForEquivalentChurn,
  refreshTrackedPromptSnapshotForIgnoredChurn,
  withBatchedPromptSnapshotWrites,
} from '#lib/server/ai/prompt-snapshots.ts';
import {
  areArticlePromptInputsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import {
  normalizeFeedSourceUrl,
  normalizeSourceUrl,
} from '#lib/server/source-url.ts';
import {
  clearPendingRedirectMetadata,
  extractPendingRedirectUrlFromMetadata,
  writePendingRedirectMetadata,
} from '#lib/redirect-banner.ts';
import {
  MAX_ARTICLE_REVISIONS_PER_ARTICLE,
  shouldRecordArticleRevision,
} from '#lib/utils/article-diff.ts';
import { getDb } from '#lib/server/db/index.ts';
import { enforceFeedUnreadCap } from '#lib/server/article-state.ts';
import { withReadingInterestSnapshot } from '#lib/server/reading-interests.ts';
import {
  fetchFeed,
  getRawFetchedItemBodies,
  normalizePublicBlogrollUrl,
  type FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { WEBHOOK_FEED_URL_PREFIX } from '#lib/server/webhook-ingest.ts';
import { applyFeedFilterRulesToArticles } from '#lib/server/feed/filter-rules.ts';
import {
  clearBackfillExhaustedMetadata,
  isBackfillExhaustedInMetadata,
  writeBackfillExhaustedMetadata,
} from '#lib/server/feed/backfill.ts';
import {
  clearFaviconRetryMetadata,
  discoverWebsiteIconUrl,
  extractFaviconRetryAtFromMetadata,
  FAVICON_RETRY_COOLDOWN_MS,
  writeFaviconRetryMetadata,
} from '#lib/server/feed/favicon.ts';
import { isPermanentSafeFetchError } from '#lib/server/network.ts';
import { isSavedPagesFeedRow } from '#lib/server/saved-pages.ts';
import {
  isRedditUrl,
  normalizeRedditUrl,
  fetchRedditSource,
} from '#lib/server/sources/reddit.ts';
import {
  fetchWebScrapeSource,
  parseWebScrapeSourceMetadata,
} from '#lib/server/sources/web-scrape.ts';
import * as preferencesMod from '#lib/server/preferences.ts';
import {
  coerceText,
  parseJsonTextArray,
  stripHtml,
  truncateSummary,
} from '#lib/server/normalization.ts';
import { estimateReadingTimeMinutes } from '#lib/server/reading-time.ts';
import { isSupportedChaptersMimeType } from '#lib/utils/podcast-chapters.ts';
import { isSupportedTranscriptMimeType } from '#lib/utils/podcast-transcript.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { withScoreHistorySuppressed } from '#lib/server/score-history.ts';
import * as webhooksMod from '#lib/server/webhooks.ts';
import type { WebhookEvent } from '#lib/server/webhooks.ts';
import {
  buildArticleWebhookPayloadsBatch,
  type ArticleWebhookPayload,
} from '#lib/server/webhook-payload.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { normalizeBcp47Tag } from '#lib/utils/language.ts';
import {
  classifyEnclosureKind,
  normalizeEnclosureKind,
  normalizeEnclosureType,
  parseEnclosureDuration,
  parseEnclosureLength,
  safeEnclosureHttpUrl,
} from '#lib/utils/enclosure.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { recordAppError } from '#lib/server/logging.ts';
import {
  cancelQueuedCrawlWorkForFeeds,
  enqueueAiProcessBatch,
  enqueueArticleCrawlBatch,
  FEED_FETCH_JOB_TYPE,
  normalizeCrawlSettings,
  queueFallbackScoringAfterTerminalCrawl,
  resolveArticleCrawlTargetUrl,
} from '#lib/server/feed/job-queue.ts';
import {
  hasStoredFullArticleBody,
  isArticleBodyOrigin,
  normalizePersistedBodyOrigin,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  normalizeFeedUrl,
  parseRedditSourceMetadata,
  reconcileFeedFetchStatus,
} from '#lib/server/feed-management.ts';
import {
  CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
  hasStoredSensitiveFeedCredentials,
  inspectStoredFeedSecrets,
  isSameHttpOrigin,
  redactUrlCredentials,
  resolveStoredFeedOutboundHeaders,
} from '#lib/server/feed-auth.ts';
import crypto from 'node:crypto';

export const MAX_CONSECUTIVE_POLL_ERRORS = 10;
// Below a day so a daily column with a fixed title and summary keeps every issue.
const REPUBLISH_WINDOW_MS = 18 * 60 * 60 * 1000;
export type PollSuspendedReason =
  | 'gone_410'
  | 'error_limit'
  | 'duplicate_redirect'
  | 'auth_redirect'
  | 'credentials_unreadable';

const SENSITIVE_FEED_CREDENTIAL_COLUMNS = [
  'auth_username',
  'auth_password',
  'cookie_header',
  'custom_headers',
] as const;

function feedHasStoredSensitiveCredentials(
  db: ReturnType<typeof getDb>,
  feedId: string,
): boolean {
  const existingCols = new Set(
    (
      db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  const presentCols = SENSITIVE_FEED_CREDENTIAL_COLUMNS.filter((col) =>
    existingCols.has(col),
  );
  if (presentCols.length === 0) return false;

  const row = db
    .prepare(`SELECT ${presentCols.join(', ')} FROM feeds WHERE id = ?`)
    .get(feedId) as Record<string, unknown> | undefined;
  if (!row) return false;
  return presentCols.some((col) => Boolean(String(row[col] ?? '').trim()));
}

function cancelNonForcedFeedFetchJobs(feedId: string, now = Date.now()): void {
  const db = getDb();
  db.prepare(
    `UPDATE jobs
     SET status = 'failed',
         error_message = CASE
           WHEN COALESCE(error_message, '') != '' THEN error_message
           ELSE 'Feed polling is suspended'
         END,
         completed_at = ?,
         started_at = NULL,
         scheduled_at = NULL
     WHERE type = ?
       AND status = 'queued'
       AND CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.feedId') END = ?
       AND COALESCE(CASE WHEN json_valid(payload) = 1
                         THEN json_extract(payload, '$.force') END, 0) != 1
       AND COALESCE(CASE WHEN json_valid(result) = 1
                         THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END, 0) > ?`,
  ).run(now, FEED_FETCH_JOB_TYPE, feedId, now);
  db.prepare(
    `DELETE FROM jobs
     WHERE type = ?
       AND status = 'queued'
       AND CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.feedId') END = ?
       AND COALESCE(CASE WHEN json_valid(payload) = 1
                         THEN json_extract(payload, '$.force') END, 0) != 1`,
  ).run(FEED_FETCH_JOB_TYPE, feedId);
}

const MAX_AUTHOR_LENGTH = 512;

interface IngestOptions {
  feedId: string;
  force?: boolean;
  countFailure?: boolean;
  now?: number | (() => number);
}

interface IngestResult {
  success: boolean;
  articlesFound: number;
  articlesNew: number;
  jobsQueued?: number;
  notModified?: boolean;
  aiEligibilityMutated?: boolean;
  skipped?: boolean;
  reason?: 'feed_disabled' | 'fetch_canceled';
  status?: 'completed' | 'already_running';
  error?: string;
  httpStatus?: number;
  retryAt?: number;
  permanentFailure?: boolean;
  feedTitle?: string;
  feedDescription?: string;
  feedLink?: string;
  feedImageUrl?: string;
}

function makeCanceledIngestResult(disabled: boolean): IngestResult {
  return {
    success: true,
    articlesFound: 0,
    articlesNew: 0,
    skipped: true,
    reason: disabled ? 'feed_disabled' : 'fetch_canceled',
    status: 'completed',
  };
}

function makeMissingFeedIngestResult(feedId: string): IngestResult {
  recordAppError({
    source: 'feed.ingester',
    error: new Error(`Feed not found: ${feedId}`),
    details: { feedId },
  });
  return {
    success: false,
    articlesFound: 0,
    articlesNew: 0,
    error: 'Feed not found',
    permanentFailure: true,
  };
}

function makeDisabledFeedIngestResult(): IngestResult {
  return {
    success: true,
    articlesFound: 0,
    articlesNew: 0,
    skipped: true,
    reason: 'feed_disabled',
    status: 'completed',
    error: 'Feed is disabled',
  };
}

function isFetchLogStillActive(
  db: ReturnType<typeof getDb>,
  feedId: string,
  logId: string,
  expectedUrl?: string,
  columnOptions?: {
    includeFetchFullText?: boolean;
    includeIgnoreEntryUpdates?: boolean;
    includeCssSelector?: boolean;
    includeRemoveSelector?: boolean;
    includeUrlRewriteRules?: boolean;
    includeUseProxy?: boolean;
    includeSourceType?: boolean;
    includeDedupStrategy?: boolean;
    includeSourceMetadata?: boolean;
  },
):
  | {
      active: true;
      url: string;
      fetchFullText: boolean;
      ignoreEntryUpdates: boolean;
      cssSelector: string | null;
      removeSelector: string | null;
      urlRewriteRules: string | null;
      useProxy: number | null;
      sourceType: string | null;
      dedupStrategy: DedupStrategy;
      sourceMetadata: string | null;
    }
  | { active: false; disabled: boolean; feedExists: boolean } {
  const row = db
    .prepare(
      `
        SELECT f.url,
               f.enabled,
               ${columnOptions?.includeFetchFullText ? 'f.fetch_full_text' : '0'} AS fetch_full_text,
               ${columnOptions?.includeIgnoreEntryUpdates ? 'f.ignore_entry_updates' : '0'} AS ignore_entry_updates,
               ${columnOptions?.includeCssSelector ? 'f.css_selector' : "''"} AS css_selector,
               ${columnOptions?.includeRemoveSelector ? 'f.remove_selector' : "''"} AS remove_selector,
               ${columnOptions?.includeUrlRewriteRules ? 'f.url_rewrite_rules' : "''"} AS url_rewrite_rules,
               ${columnOptions?.includeUseProxy ? 'f.use_proxy' : '0'} AS use_proxy,
               ${columnOptions?.includeSourceType ? 'f.source_type' : "'rss'"} AS source_type,
               ${columnOptions?.includeDedupStrategy ? 'f.dedup_strategy' : "'default'"} AS dedup_strategy,
               ${columnOptions?.includeSourceMetadata ? 'f.source_metadata' : 'NULL'} AS source_metadata,
               l.status AS log_status,
               CASE
                 WHEN l.rowid IS NOT NULL AND EXISTS (
                   SELECT 1 FROM feed_fetch_logs n
                   WHERE n.feed_id = f.id AND n.rowid > l.rowid
                 ) THEN 1
                 ELSE 0
               END AS has_newer_log
        FROM feeds f
        LEFT JOIN feed_fetch_logs l ON l.id = ?
        WHERE f.id = ?
      `,
    )
    .get(logId, feedId) as
    | {
        url: string;
        enabled: number | null;
        fetch_full_text: number | null;
        ignore_entry_updates: number | null;
        css_selector: string | null;
        remove_selector: string | null;
        url_rewrite_rules: string | null;
        use_proxy: number | null;
        source_type: string | null;
        dedup_strategy: string | null;
        source_metadata: string | null;
        log_status: string | null;
        has_newer_log: number;
      }
    | undefined;
  if (!row) {
    return { active: false, disabled: false, feedExists: false };
  }
  if (
    row.log_status !== 'fetching' ||
    row.has_newer_log === 1 ||
    !row.enabled ||
    (expectedUrl !== undefined && row.url !== expectedUrl)
  ) {
    return {
      active: false,
      disabled: !row.enabled,
      feedExists: true,
    };
  }
  return {
    active: true,
    url: row.url,
    fetchFullText: Boolean(row.fetch_full_text),
    ignoreEntryUpdates: Boolean(row.ignore_entry_updates),
    cssSelector: row.css_selector ?? null,
    removeSelector: row.remove_selector ?? null,
    urlRewriteRules: row.url_rewrite_rules ?? null,
    useProxy: row.use_proxy ?? null,
    sourceType: row.source_type ?? null,
    dedupStrategy: normalizeDedupStrategy(row.dedup_strategy),
    sourceMetadata: row.source_metadata ?? null,
  };
}

function cancelFetchLogIfActive(
  db: ReturnType<typeof getDb>,
  feedId: string,
  logId: string,
  completedAt: number,
  feedExists: boolean,
): void {
  db.prepare(
    `
      UPDATE feed_fetch_logs
      SET status = 'canceled',
          completed_at = COALESCE(completed_at, ?)
      WHERE id = ? AND status IN ('pending', 'fetching')
    `,
  ).run(completedAt, logId);
  if (feedExists) {
    reconcileFeedFetchStatus([feedId], completedAt, db);
  }
}

export function normalizeArticleUrl(value: string): string {
  return normalizeSourceUrl(value, true, true);
}
function normalizeGuid(value: string | undefined): string {
  return String(value || '').trim();
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/**
 * Single-pass linear-time equivalent of `/<\/?[a-z!][^>]*>/i.test(value)`.
 * Once the earliest `<` followed by `[A-Za-z!]` or `/[A-Za-z!]` is located,
 * any closing `>` at or after `afterPrefix` completes a tag match, whereas if
 * no `>` follows `afterPrefix`, no later `<` can have a closing `>` either.
 */
export function hasHtmlTagMarkup(value: string): boolean {
  let scanPos = 0;
  while (scanPos < value.length) {
    const lt = value.indexOf('<', scanPos);
    if (lt === -1 || lt + 1 >= value.length) return false;
    const c1 = value.charCodeAt(lt + 1);
    if (c1 === 0x2f) {
      if (lt + 2 >= value.length) return false;
      const c2 = value.charCodeAt(lt + 2);
      if (isAsciiAlphaCode(c2) || c2 === 0x21) {
        return value.indexOf('>', lt + 3) !== -1;
      }
    } else if (isAsciiAlphaCode(c1) || c1 === 0x21) {
      return value.indexOf('>', lt + 2) !== -1;
    }
    scanPos = lt + 1;
  }
  return false;
}

/**
 * Single-pass linear-time equivalent of `/<[a-z][\s\S]*>/i.test(value)`.
 * Once the earliest `<` followed by `[A-Za-z]` is located, a match exists if
 * and only if at least one `>` follows that two-character prefix.
 */
export function hasOpeningHtmlTagMarkup(value: string): boolean {
  let scanPos = 0;
  while (scanPos < value.length) {
    const lt = value.indexOf('<', scanPos);
    if (lt === -1 || lt + 1 >= value.length) return false;
    if (isAsciiAlphaCode(value.charCodeAt(lt + 1))) {
      return value.indexOf('>', lt + 2) !== -1;
    }
    scanPos = lt + 1;
  }
  return false;
}

function getRedditCanonicalIdSuffix(guid: string): string | null {
  const match = /^t[13]_([a-z0-9_-]+)$/i.exec(guid.trim());
  return match ? match[1].toLowerCase() : null;
}

function getRedditLegacyIdSuffix(guid: string): string | null {
  const match = /^reddit_([a-z0-9_-]+)$/i.exec(guid.trim());
  return match ? match[1].toLowerCase() : null;
}

function areRedditGuidAliases(guidA: string, guidB: string): boolean {
  if (!guidA || !guidB) return false;
  const canonicalA = getRedditCanonicalIdSuffix(guidA);
  const legacyB = getRedditLegacyIdSuffix(guidB);
  if (canonicalA && legacyB && canonicalA === legacyB) return true;
  const legacyA = getRedditLegacyIdSuffix(guidA);
  const canonicalB = getRedditCanonicalIdSuffix(guidB);
  return Boolean(legacyA && canonicalB && legacyA === canonicalB);
}

/**
 * Generates a deterministic article ID according to the feed's deduplication
 * strategy. Under `'default'`, items with a GUID remain anchored to
 * `(feedId, guid)`; GUID-less items hash `(feedId, normalizedUrl, lowercaseTitle)`.
 */
export function generateArticleId(
  feedId: string,
  url: string,
  title: string,
  guid?: string,
  strategy: DedupStrategy = 'default',
): string {
  const normalizedUrl = normalizeArticleUrl(url);
  const lowercaseTitle = title.trim().toLowerCase();
  let identity: string;
  switch (strategy) {
    case 'url':
      identity = `${feedId}|url|${normalizedUrl}`;
      break;
    case 'title':
      identity =
        lowercaseTitle && lowercaseTitle !== 'untitled'
          ? `${feedId}|title|${lowercaseTitle}`
          : `${feedId}|url|${normalizedUrl}`;
      break;
    case 'url_and_title':
      identity = `${feedId}|url|${normalizedUrl}|title|${lowercaseTitle}`;
      break;
    default: {
      const normalizedGuid = normalizeGuid(guid);
      identity = normalizedGuid
        ? `${feedId}|guid|${normalizedGuid}`
        : `${feedId}|url|${normalizedUrl}|title|${lowercaseTitle}`;
      break;
    }
  }
  return crypto
    .createHash('sha256')
    .update(identity)
    .digest('hex')
    .substring(0, 32);
}

function legacyArticleId(url: string, title: string, guid?: string): string {
  const identity = guid ? guid : `${url}|${title}`;
  return crypto
    .createHash('sha256')
    .update(identity)
    .digest('hex')
    .substring(0, 32);
}

const ARTICLE_INSERT_CHUNK_SIZE = 50;
const ARTICLE_SELECT_CHUNK_SIZE = 400;
const ALLOWED_WEBHOOK_EVENTS = new Set([
  'article.saved',
  'article.manual_save',
  'article.read',
  'article.thumbs_up',
  'article.ingested',
]);
const tableColumnsByDb = new WeakMap<
  ReturnType<typeof getDb>,
  Map<string, Set<string>>
>();

function getTableColumns(table: 'articles' | 'feeds'): Set<string> {
  const db = getDb();
  let byTable = tableColumnsByDb.get(db);
  if (!byTable) {
    byTable = new Map();
    tableColumnsByDb.set(db, byTable);
  }
  let columns = byTable.get(table);
  if (!columns || columns.size === 0) {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    columns = new Set(rows.map((row) => row.name));
    if (columns.size > 0) {
      byTable.set(table, columns);
    }
  }
  return columns;
}

function hasArticleColumn(column: string): boolean {
  return getTableColumns('articles').has(column);
}

function hasFeedColumn(column: string): boolean {
  return getTableColumns('feeds').has(column);
}

function hasEnabledWebhookForEvent(eventType: string): boolean {
  const rows = getDb()
    .prepare('SELECT events FROM webhooks WHERE enabled = 1')
    .all() as Array<{ events: string }>;
  return rows.some((row) => {
    try {
      const parsed: unknown = JSON.parse(row.events);
      return (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every(
          (event) =>
            typeof event === 'string' && ALLOWED_WEBHOOK_EVENTS.has(event),
        ) &&
        parsed.includes(eventType)
      );
    } catch {
      return false;
    }
  });
}

function resolveNow(now?: number | (() => number)): number {
  return typeof now === 'function' ? now() : (now ?? Date.now());
}

function settleActiveFetchLogError<T>(
  db: ReturnType<typeof getDb>,
  params: {
    feedId: string;
    logId: string;
    expectedUrl: string;
    now?: number | (() => number);
    errorMessage: string;
    onSettled: (completedAt: number) => T;
  },
):
  | { canceled: true; disabled: boolean }
  | { canceled: false; completedAt: number; result: T } {
  const { feedId, logId, expectedUrl, now, errorMessage, onSettled } = params;
  return db
    .transaction(() => {
      const completedAt = resolveNow(now);
      const state = isFetchLogStillActive(db, feedId, logId, expectedUrl);
      if (!state.active) {
        cancelFetchLogIfActive(
          db,
          feedId,
          logId,
          completedAt,
          state.feedExists,
        );
        return { canceled: true as const, disabled: state.disabled };
      }
      const updated = db
        .prepare(
          "UPDATE feed_fetch_logs SET status = ?, error_message = ?, completed_at = ? WHERE id = ? AND status IN ('pending', 'fetching')",
        )
        .run('error', errorMessage, completedAt, logId);
      if (updated.changes === 0) {
        return { canceled: true as const, disabled: false };
      }
      return {
        canceled: false as const,
        completedAt,
        result: onSettled(completedAt),
      };
    })
    .immediate();
}

export async function ingestFeed(
  options: IngestOptions,
): Promise<IngestResult> {
  const db = getDb();
  const { feedId } = options;

  const feedRecord = db
    .prepare(
      'SELECT url, enabled, etag, last_modified_header, fetch_count_since_change, custom_title, source_type, source_metadata, use_proxy, last_fetch_status, error_count, last_fetch_at, auth_username, auth_password, cookie_header, user_agent, custom_headers, poll_suspended_reason, redirected_from_url, icon_url, site_url FROM feeds WHERE id = ?',
    )
    .get(feedId) as
    | {
        url: string;
        enabled: number | null;
        etag: string | null;
        last_modified_header: string | null;
        fetch_count_since_change: number;
        custom_title: number;
        source_type: string | null;
        source_metadata: string | null;
        use_proxy: number | null;
        last_fetch_status: string | null;
        error_count: number | null;
        last_fetch_at: number | null;
        auth_username: string | null;
        auth_password: string | null;
        cookie_header: string | null;
        user_agent: string | null;
        custom_headers: string | null;
        poll_suspended_reason: string | null;
        redirected_from_url: string | null;
        icon_url: string | null;
        site_url: string | null;
      }
    | undefined;

  if (!feedRecord || isSavedPagesFeedRow(feedRecord)) {
    return makeMissingFeedIngestResult(feedId);
  }

  if (!feedRecord.enabled) {
    return makeDisabledFeedIngestResult();
  }

  const secretState = inspectStoredFeedSecrets(feedRecord);
  if (
    feedRecord.poll_suspended_reason ===
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON &&
    !secretState.hasUnreadableSecret
  ) {
    const recoveredAt = resolveNow(options.now);
    db.prepare(
      `UPDATE feeds
       SET poll_suspended_reason = NULL,
           error_count = 0,
           last_error = NULL,
           last_http_status = NULL,
           updated_at = ?
       WHERE id = ? AND poll_suspended_reason = ?`,
    ).run(recoveredAt, feedId, CREDENTIALS_UNREADABLE_SUSPENDED_REASON);
    feedRecord.poll_suspended_reason = null;
    feedRecord.error_count = 0;
  } else if (feedRecord.poll_suspended_reason && !options.force) {
    return {
      success: true,
      articlesFound: 0,
      articlesNew: 0,
      skipped: true,
      status: 'completed',
      error: `Feed polling is suspended (${feedRecord.poll_suspended_reason})`,
    };
  }

  const startedAt = resolveNow(options.now);
  const startOutcome = db
    .transaction(() => {
      const staleBefore = startedAt - 10 * 60 * 1000;
      db.prepare(
        `
          UPDATE feed_fetch_logs
          SET status = 'error',
              error_message = 'Fetch abandoned after its lease expired',
              completed_at = ?
          WHERE feed_id = ? AND status IN ('pending', 'fetching')
            AND COALESCE(started_at, created_at) <= ?
        `,
      ).run(startedAt, feedId, staleBefore);

      const current = db
        .prepare('SELECT url, enabled FROM feeds WHERE id = ?')
        .get(feedId) as { url: string; enabled: number | null } | undefined;
      if (!current) return { kind: 'missing' as const };
      if (!current.enabled) {
        reconcileFeedFetchStatus([feedId], startedAt, db);
        return { kind: 'disabled' as const };
      }
      if (current.url !== feedRecord.url) {
        reconcileFeedFetchStatus([feedId], startedAt, db);
        return { kind: 'canceled' as const };
      }

      const activeFetch = db
        .prepare(
          `
            SELECT id FROM feed_fetch_logs
            WHERE feed_id = ? AND status IN ('pending', 'fetching')
            LIMIT 1
          `,
        )
        .get(feedId) as { id: string } | undefined;
      if (activeFetch) return { kind: 'already_running' as const };

      const nextLogId = crypto.randomUUID();
      db.prepare(
        'INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(nextLogId, feedId, 'fetching', startedAt, startedAt);
      db.prepare(
        "UPDATE feeds SET last_fetch_status = 'fetching', updated_at = ? WHERE id = ?",
      ).run(startedAt, feedId);
      return { kind: 'started' as const, logId: nextLogId };
    })
    .immediate();

  if (startOutcome.kind === 'missing') {
    return makeMissingFeedIngestResult(feedId);
  }
  if (startOutcome.kind === 'disabled') {
    return makeDisabledFeedIngestResult();
  }
  if (startOutcome.kind === 'canceled') {
    return makeCanceledIngestResult(false);
  }
  if (startOutcome.kind === 'already_running') {
    return {
      success: true,
      articlesFound: 0,
      articlesNew: 0,
      skipped: true,
      status: 'already_running',
      error: 'Feed refresh already in progress',
    };
  }

  const logId = startOutcome.logId;
  let effectiveExpectedUrl = feedRecord.url;
  const sourceType = feedRecord.source_type || 'rss';
  if (secretState.unreadableError) {
    const safeError = secretState.unreadableError;
    const unreadableOutcome = settleActiveFetchLogError(db, {
      feedId,
      logId,
      expectedUrl: effectiveExpectedUrl,
      now: options.now,
      errorMessage: safeError,
      onSettled: (completedAt) => {
        db.prepare(
          `UPDATE feeds
           SET last_fetch_status = 'error',
               last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
               last_error = ?,
               last_http_status = NULL,
               poll_suspended_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          completedAt,
          safeError,
          CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
          completedAt,
          feedId,
        );
        cancelNonForcedFeedFetchJobs(feedId, completedAt);
        cancelQueuedCrawlWorkForFeeds([feedId], db);
      },
    });

    if (unreadableOutcome.canceled) {
      return makeCanceledIngestResult(unreadableOutcome.disabled);
    }
    recordAppError({
      source: 'feed.ingester.credentials',
      error: safeError,
      details: {
        feedId,
        sourceType,
        pollSuspendedReason: CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      },
    });
    return {
      success: false,
      articlesFound: 0,
      articlesNew: 0,
      error: safeError,
      permanentFailure: true,
    };
  }
  try {
    const sourceMetadata = parseRedditSourceMetadata(
      feedRecord.source_metadata,
    );
    const canonicalUrl =
      sourceType === 'reddit'
        ? sourceMetadata.originalUrl || feedRecord.url
        : normalizeFeedUrl(feedRecord.url);
    const outboundHeaders = resolveStoredFeedOutboundHeaders(feedRecord, {
      strictSecretRead: true,
    });
    const authFetchOptions = {
      ...(outboundHeaders.authorization
        ? { authorization: outboundHeaders.authorization }
        : {}),
      ...(outboundHeaders.cookie ? { cookie: outboundHeaders.cookie } : {}),
      ...(outboundHeaders.userAgent
        ? { userAgent: outboundHeaders.userAgent }
        : {}),
      ...(outboundHeaders.customHeaders
        ? { customHeaders: outboundHeaders.customHeaders }
        : {}),
    };
    const proxyBaseUrl =
      outboundHeaders.hasSensitiveAuthHeaders ||
      hasStoredSensitiveFeedCredentials(feedRecord)
        ? undefined
        : getConfiguredProxyBaseUrl();
    const proxyEnabled =
      Boolean(feedRecord.use_proxy && proxyBaseUrl) &&
      (sourceType !== 'reddit' ||
        Boolean(sourceMetadata.originalUrl) ||
        isRedditUrl(feedRecord.url));

    let fetchResult: Awaited<ReturnType<typeof fetchFeed>>;
    if (sourceType === 'reddit') {
      const shouldNormalizeReddit = Boolean(
        sourceMetadata.originalUrl || isRedditUrl(feedRecord.url),
      );
      const redditSource = shouldNormalizeReddit
        ? normalizeRedditUrl(canonicalUrl)
        : {
            originalUrl: canonicalUrl,
            normalizedUrl: canonicalUrl,
            redditKind: 'unknown' as const,
            fetchUrl: canonicalUrl,
          };
      fetchResult = await fetchRedditSource(redditSource, {
        proxyBaseUrl: proxyEnabled ? proxyBaseUrl : undefined,
        etag: options.force ? undefined : feedRecord.etag || undefined,
        lastModified: options.force
          ? undefined
          : feedRecord.last_modified_header || undefined,
        ...authFetchOptions,
      });
    } else if (sourceType === 'web_scrape') {
      const scrapeSelectors = parseWebScrapeSourceMetadata(
        feedRecord.source_metadata,
      );
      if (!scrapeSelectors) {
        fetchResult = {
          success: false,
          items: [],
          error: 'Web scrape feed is missing valid CSS selectors',
        };
      } else {
        fetchResult = await fetchWebScrapeSource(
          canonicalUrl,
          scrapeSelectors,
          {
            proxyBaseUrl: feedRecord.use_proxy ? proxyBaseUrl : undefined,
            etag: options.force ? undefined : feedRecord.etag || undefined,
            lastModified: options.force
              ? undefined
              : feedRecord.last_modified_header || undefined,
            ...authFetchOptions,
          },
        );
      }
    } else {
      fetchResult = await fetchFeed(canonicalUrl, {
        etag: options.force ? undefined : feedRecord.etag || undefined,
        lastModified: options.force
          ? undefined
          : feedRecord.last_modified_header || undefined,
        proxyBaseUrl: feedRecord.use_proxy ? proxyBaseUrl : undefined,
        ...authFetchOptions,
      });
    }

    const feedExtraSecrets = [
      secretState.authPassword,
      secretState.cookieHeader,
      ...Object.values(secretState.customHeaders),
    ];
    const suspendRedirectFailure = (
      reason: 'duplicate_redirect' | 'auth_redirect',
      rawMessage: string,
      targetUrl: string,
    ): IngestResult => {
      const safeError = redactBoundedSecrets(
        rawMessage,
        MAX_DIAGNOSTIC_ERROR_LENGTH,
        feedExtraSecrets,
      );
      const safeTargetUrl = redactUrlCredentials(targetUrl);
      const supportsSourceMetadata = hasFeedColumn('source_metadata');
      const nextSourceMetadata = supportsSourceMetadata
        ? writePendingRedirectMetadata(
            feedRecord.source_metadata,
            safeTargetUrl,
          )
        : null;
      const recordedHttpStatus =
        fetchResult.httpStatus ?? (fetchResult.success ? 200 : null);
      const increment = options.countFailure === false ? 0 : 1;
      const suspendOutcome = settleActiveFetchLogError(db, {
        feedId,
        logId,
        expectedUrl: effectiveExpectedUrl,
        now: options.now,
        errorMessage: safeError,
        onSettled: (completedAt) => {
          db.prepare(
            `UPDATE feeds
             SET last_fetch_status = 'error',
                 last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
                 last_error = ?,
                 error_count = CASE
                   WHEN COALESCE(error_count, 0) = 0 THEN 1
                   ELSE COALESCE(error_count, 0) + ?
                 END,
                 last_http_status = ?,
                 poll_suspended_reason = ?,
                 ${supportsSourceMetadata && nextSourceMetadata !== null ? 'source_metadata = ?,' : ''}
                 updated_at = ?
             WHERE id = ?`,
          ).run(
            completedAt,
            safeError,
            increment,
            recordedHttpStatus,
            reason,
            ...(supportsSourceMetadata && nextSourceMetadata !== null
              ? [nextSourceMetadata]
              : []),
            completedAt,
            feedId,
          );
          cancelNonForcedFeedFetchJobs(feedId, completedAt);
        },
      });

      if (suspendOutcome.canceled) {
        return makeCanceledIngestResult(suspendOutcome.disabled);
      }
      return {
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: safeError,
        permanentFailure: true,
      };
    };

    const suspendDuplicateRedirect = (targetUrl: string): IngestResult =>
      suspendRedirectFailure(
        'duplicate_redirect',
        `Feed permanently redirects to existing subscription (${targetUrl})`,
        targetUrl,
      );

    const suspendCrossOriginAuthRedirect = (targetUrl: string): IngestResult =>
      suspendRedirectFailure(
        'auth_redirect',
        `Feed permanently redirects to a new origin (${targetUrl}); update the URL and re-enter credentials in Feed Settings to authorize forwarding.`,
        targetUrl,
      );

    const crossOriginPermanentTargetUrl =
      sourceType !== 'reddit'
        ? fetchResult.permanentRedirect && fetchResult.subscriptionUrl
          ? fetchResult.subscriptionUrl
          : !fetchResult.success &&
              fetchResult.permanentRedirectUrl &&
              (fetchResult.httpStatus === 401 ||
                fetchResult.httpStatus === 403 ||
                fetchResult.errorCode === 'unsupported_content_type' ||
                Boolean(fetchResult.crossOriginAuthTargetUrl))
            ? fetchResult.permanentRedirectUrl
            : null
        : null;
    if (
      crossOriginPermanentTargetUrl &&
      !isSameHttpOrigin(crossOriginPermanentTargetUrl, canonicalUrl) &&
      feedHasStoredSensitiveCredentials(db, feedId)
    ) {
      return suspendCrossOriginAuthRedirect(
        redactUrlCredentials(crossOriginPermanentTargetUrl),
      );
    }

    if (!fetchResult.success) {
      const increment = options.countFailure === false ? 0 : 1;
      const httpStatus = fetchResult.httpStatus ?? null;
      const safeFetchError = redactBoundedSecrets(
        fetchResult.error || 'Unknown error',
        MAX_DIAGNOSTIC_ERROR_LENGTH,
        feedExtraSecrets,
      );
      const failedOutcome = settleActiveFetchLogError(db, {
        feedId,
        logId,
        expectedUrl: effectiveExpectedUrl,
        now: options.now,
        errorMessage: safeFetchError,
        onSettled: (completedAt) => {
          const liveFeed = db
            .prepare(
              'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
            )
            .get(feedId) as
            | {
                error_count: number | null;
                poll_suspended_reason: string | null;
              }
            | undefined;
          const priorErrorCount = Math.max(
            0,
            Number(liveFeed?.error_count ?? feedRecord.error_count ?? 0),
          );
          const nextErrorCount =
            priorErrorCount === 0 ? 1 : priorErrorCount + increment;
          const liveSuspendedReason =
            liveFeed !== undefined
              ? liveFeed.poll_suspended_reason || null
              : feedRecord.poll_suspended_reason || null;
          const nextSuspendedReason: string | null =
            httpStatus === 410
              ? 'gone_410'
              : nextErrorCount >= MAX_CONSECUTIVE_POLL_ERRORS
                ? 'error_limit'
                : liveSuspendedReason;
          db.prepare(
            `UPDATE feeds
             SET last_fetch_status = 'error',
                 last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
                 last_error = ?,
                 error_count = ?,
                 last_http_status = ?,
                 poll_suspended_reason = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(
            completedAt,
            safeFetchError,
            nextErrorCount,
            httpStatus,
            nextSuspendedReason,
            completedAt,
            feedId,
          );
          if (nextSuspendedReason) {
            cancelNonForcedFeedFetchJobs(feedId, completedAt);
          }
          return nextSuspendedReason;
        },
      });

      if (failedOutcome.canceled) {
        return makeCanceledIngestResult(failedOutcome.disabled);
      }
      const nextSuspendedReason = failedOutcome.result;
      const hasActivePublisherRetryDeadline =
        fetchResult.retryAt !== undefined &&
        fetchResult.retryAt > failedOutcome.completedAt &&
        !fetchResult.permanentFailure &&
        httpStatus !== 410;
      recordAppError({
        source: 'feed.ingester.fetch',
        error: safeFetchError,
        details: {
          feedId,
          sourceType,
          proxyEnabled,
          proxyConfigured: Boolean(proxyBaseUrl),
          canonicalUrl: redactBoundedSecrets(
            canonicalUrl,
            MAX_DIAGNOSTIC_ERROR_LENGTH,
            feedExtraSecrets,
          ),
          httpStatus,
          pollSuspendedReason: nextSuspendedReason,
        },
      });
      return {
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: safeFetchError,
        httpStatus: fetchResult.httpStatus,
        retryAt: fetchResult.retryAt,
        permanentFailure: Boolean(
          fetchResult.permanentFailure ||
          httpStatus === 410 ||
          (nextSuspendedReason && !hasActivePublisherRetryDeadline),
        ),
      };
    }

    let migratedRedirect: {
      url: string;
      redirectedFromUrl: string | null;
    } | null = null;

    if (sourceType === 'reddit') {
      const normalizedUrl = normalizeRedditUrl(canonicalUrl).normalizedUrl;
      if (feedRecord.url !== normalizedUrl) {
        const preCommitCheck = db
          .transaction(() => {
            const now = resolveNow(options.now);
            const state = isFetchLogStillActive(
              db,
              feedId,
              logId,
              feedRecord.url,
            );
            if (!state.active) {
              cancelFetchLogIfActive(db, feedId, logId, now, state.feedExists);
              return { canceled: true as const, disabled: state.disabled };
            }
            let nextExpectedUrl = feedRecord.url;
            const duplicateFeed = db
              .prepare('SELECT id FROM feeds WHERE url = ? AND id != ?')
              .get(normalizedUrl, feedId) as { id: string } | undefined;
            if (!duplicateFeed) {
              const changed = db
                .prepare(
                  'UPDATE feeds SET url = ?, updated_at = ? WHERE id = ? AND url = ?',
                )
                .run(normalizedUrl, now, feedId, feedRecord.url).changes;
              if (changed > 0) {
                nextExpectedUrl = normalizedUrl;
              }
            }
            return { canceled: false as const, expectedUrl: nextExpectedUrl };
          })
          .immediate();
        if (preCommitCheck.canceled) {
          return makeCanceledIngestResult(preCommitCheck.disabled);
        }
        effectiveExpectedUrl = preCommitCheck.expectedUrl;
      }
    } else {
      const targetUrl =
        fetchResult.subscriptionUrl && fetchResult.permanentRedirect === true
          ? normalizeFeedUrl(fetchResult.subscriptionUrl)
          : canonicalUrl;
      const permanentlyRedirected = targetUrl !== canonicalUrl;

      if (permanentlyRedirected) {
        const duplicateFeed = db
          .prepare('SELECT id FROM feeds WHERE url = ? AND id != ?')
          .get(targetUrl, feedId) as { id: string } | undefined;
        if (duplicateFeed) {
          return suspendDuplicateRedirect(targetUrl);
        }
        const priorOriginUrl = feedRecord.redirected_from_url
          ? normalizeFeedUrl(feedRecord.redirected_from_url)
          : null;
        migratedRedirect = {
          url: targetUrl,
          redirectedFromUrl:
            priorOriginUrl && priorOriginUrl === targetUrl
              ? null
              : priorOriginUrl || feedRecord.url,
        };
      } else if (feedRecord.url !== canonicalUrl) {
        const preCommitCheck = db
          .transaction(() => {
            const now = resolveNow(options.now);
            const state = isFetchLogStillActive(
              db,
              feedId,
              logId,
              feedRecord.url,
            );
            if (!state.active) {
              cancelFetchLogIfActive(db, feedId, logId, now, state.feedExists);
              return { canceled: true as const, disabled: state.disabled };
            }
            let nextExpectedUrl = feedRecord.url;
            const duplicateFeed = db
              .prepare('SELECT id FROM feeds WHERE url = ? AND id != ?')
              .get(canonicalUrl, feedId) as { id: string } | undefined;
            if (!duplicateFeed) {
              const changed = db
                .prepare(
                  'UPDATE feeds SET url = ?, updated_at = ? WHERE id = ? AND url = ?',
                )
                .run(canonicalUrl, now, feedId, feedRecord.url).changes;
              if (changed > 0) {
                nextExpectedUrl = canonicalUrl;
              }
            }
            return { canceled: false as const, expectedUrl: nextExpectedUrl };
          })
          .immediate();
        if (preCommitCheck.canceled) {
          return makeCanceledIngestResult(preCommitCheck.disabled);
        }
        effectiveExpectedUrl = preCommitCheck.expectedUrl;
      }
    }

    let faviconRetryUpdate: number | null | undefined;
    let discoveredFallbackIconUrl: string | undefined;
    const existingIconUrl = coerceText(feedRecord.icon_url);
    const incomingIconUrl = coerceText(fetchResult.imageUrl);
    if (sourceType !== 'reddit') {
      if (!existingIconUrl && !incomingIconUrl) {
        const nowForFavicon = resolveNow(options.now);
        const retryAt = extractFaviconRetryAtFromMetadata(
          feedRecord.source_metadata,
        );
        if (retryAt === null || nowForFavicon >= retryAt) {
          const discoveredIcon = await discoverWebsiteIconUrl({
            siteUrl: fetchResult.link || feedRecord.site_url,
            feedUrl: fetchResult.subscriptionUrl || canonicalUrl,
            proxyBaseUrl: feedRecord.use_proxy ? proxyBaseUrl : undefined,
            userAgent: outboundHeaders.userAgent,
          });
          if (discoveredIcon) {
            discoveredFallbackIconUrl = discoveredIcon;
            if (!fetchResult.notModified) {
              fetchResult = { ...fetchResult, imageUrl: discoveredIcon };
            }
            if (retryAt !== null) {
              faviconRetryUpdate = null;
            }
          } else {
            faviconRetryUpdate = nowForFavicon + FAVICON_RETRY_COOLDOWN_MS;
          }
        }
      } else if (
        incomingIconUrl &&
        extractFaviconRetryAtFromMetadata(feedRecord.source_metadata) !== null
      ) {
        faviconRetryUpdate = null;
      }
    }

    if (fetchResult.notModified) {
      let notModifiedOutcome:
        { canceled: true; disabled: boolean } | { canceled: false };
      try {
        notModifiedOutcome = db
          .transaction(() => {
            const completedAt = resolveNow(options.now);
            const state = isFetchLogStillActive(
              db,
              feedId,
              logId,
              effectiveExpectedUrl,
            );
            if (!state.active) {
              cancelFetchLogIfActive(
                db,
                feedId,
                logId,
                completedAt,
                state.feedExists,
              );
              return { canceled: true as const, disabled: state.disabled };
            }
            const updated = db
              .prepare(
                "UPDATE feed_fetch_logs SET status = ?, articles_found = 0, articles_new = 0, completed_at = ? WHERE id = ? AND status IN ('pending', 'fetching')",
              )
              .run('success', completedAt, logId);
            if (updated.changes === 0) {
              return { canceled: true as const, disabled: false };
            }
            let nextMetaOn304: string | null = null;
            if (hasFeedColumn('source_metadata')) {
              let workingMeta = feedRecord?.source_metadata ?? '{}';
              let metaChanged = false;
              if (extractPendingRedirectUrlFromMetadata(workingMeta) !== null) {
                workingMeta = clearPendingRedirectMetadata(workingMeta);
                metaChanged = true;
              }
              if (
                migratedRedirect &&
                isBackfillExhaustedInMetadata(workingMeta)
              ) {
                workingMeta = clearBackfillExhaustedMetadata(workingMeta);
                metaChanged = true;
              }
              if (faviconRetryUpdate === null) {
                if (extractFaviconRetryAtFromMetadata(workingMeta) !== null) {
                  workingMeta = clearFaviconRetryMetadata(workingMeta);
                  metaChanged = true;
                }
              } else if (typeof faviconRetryUpdate === 'number') {
                workingMeta = writeFaviconRetryMetadata(
                  workingMeta,
                  faviconRetryUpdate,
                );
                metaChanged = true;
              }
              if (metaChanged) {
                nextMetaOn304 = workingMeta;
              }
            }
            const iconUpdateOn304 = discoveredFallbackIconUrl
              ? redactUrlCredentials(discoveredFallbackIconUrl)
              : null;
            if (migratedRedirect) {
              db.prepare(
                `UPDATE feeds
                 SET url = ?,
                     redirected_from_url = ?,
                     etag = ?,
                     last_modified_header = ?,
                     ${hasFeedColumn('next_page_url') ? 'next_page_url = NULL,' : ''}
                     ${hasFeedColumn('next_page_offset') ? 'next_page_offset = 0,' : ''}
                     poll_suspended_reason = NULL,
                     ${nextMetaOn304 !== null ? 'source_metadata = ?,' : ''}
                     ${iconUpdateOn304 !== null ? 'icon_url = ?,' : ''}
                     last_http_status = 304,
                     last_fetch_status = 'success',
                     last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
                     error_count = 0,
                     last_error = '',
                     fetch_count_since_change = ?,
                     updated_at = ?
                 WHERE id = ? AND url = ?`,
              ).run(
                migratedRedirect.url,
                migratedRedirect.redirectedFromUrl,
                fetchResult.etag ?? null,
                fetchResult.lastModified ?? null,
                ...(nextMetaOn304 !== null ? [nextMetaOn304] : []),
                ...(iconUpdateOn304 !== null ? [iconUpdateOn304] : []),
                completedAt,
                (feedRecord?.fetch_count_since_change || 0) + 1,
                completedAt,
                feedId,
                effectiveExpectedUrl,
              );
            } else {
              db.prepare(
                `UPDATE feeds
                 SET etag = COALESCE(?, etag),
                     last_modified_header = COALESCE(?, last_modified_header),
                     poll_suspended_reason = NULL,
                     ${nextMetaOn304 !== null ? 'source_metadata = ?,' : ''}
                     ${iconUpdateOn304 !== null ? 'icon_url = ?,' : ''}
                     last_http_status = 304,
                     last_fetch_status = 'success',
                     last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
                     error_count = 0,
                     last_error = '',
                     fetch_count_since_change = ?,
                     updated_at = ?
                 WHERE id = ? AND url = ?`,
              ).run(
                fetchResult.etag ?? null,
                fetchResult.lastModified ?? null,
                ...(nextMetaOn304 !== null ? [nextMetaOn304] : []),
                ...(iconUpdateOn304 !== null ? [iconUpdateOn304] : []),
                completedAt,
                (feedRecord?.fetch_count_since_change || 0) + 1,
                completedAt,
                feedId,
                effectiveExpectedUrl,
              );
            }
            return { canceled: false as const };
          })
          .immediate();
      } catch (err) {
        if (
          migratedRedirect &&
          err instanceof Error &&
          err.message.includes('UNIQUE constraint')
        ) {
          return suspendDuplicateRedirect(migratedRedirect.url);
        }
        throw err;
      }

      if (notModifiedOutcome.canceled) {
        return makeCanceledIngestResult(notModifiedOutcome.disabled);
      }
      return {
        success: true,
        notModified: true,
        articlesFound: 0,
        articlesNew: 0,
        aiEligibilityMutated: false,
        status: 'completed',
      };
    }

    try {
      return commitFetchedFeedResult({
        feedId,
        fetchResult,
        logId,
        startedAt,
        now: options.now,
        expectedUrl: effectiveExpectedUrl,
        customTitle: Boolean(feedRecord?.custom_title),
        fetchCountSinceChange: feedRecord?.fetch_count_since_change || 0,
        migratedRedirect: migratedRedirect ?? undefined,
        recordHttpStatus: fetchResult.httpStatus ?? 200,
        ...(faviconRetryUpdate !== undefined
          ? { faviconRetryAt: faviconRetryUpdate }
          : {}),
      });
    } catch (err) {
      if (
        migratedRedirect &&
        err instanceof Error &&
        err.message.includes('UNIQUE constraint') &&
        err.message.includes('feeds.url')
      ) {
        return suspendDuplicateRedirect(migratedRedirect.url);
      }
      throw err;
    }
  } catch (err) {
    const errorMessage = redactBoundedSecrets(
      err instanceof Error ? err.message : 'Feed ingestion failed',
      MAX_DIAGNOSTIC_ERROR_LENGTH,
      [
        secretState.authPassword,
        secretState.cookieHeader,
        ...Object.values(secretState.customHeaders),
      ],
    );
    const increment = options.countFailure === false ? 0 : 1;
    const catchOutcome = settleActiveFetchLogError(db, {
      feedId,
      logId,
      expectedUrl: effectiveExpectedUrl,
      now: options.now,
      errorMessage: errorMessage,
      onSettled: (completedAt) => {
        const liveFeed = db
          .prepare(
            'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get(feedId) as
          | {
              error_count: number | null;
              poll_suspended_reason: string | null;
            }
          | undefined;
        const priorErrorCount = Math.max(
          0,
          Number(liveFeed?.error_count ?? feedRecord.error_count ?? 0),
        );
        const nextErrorCount =
          priorErrorCount === 0 ? 1 : priorErrorCount + increment;
        const liveSuspendedReason =
          liveFeed !== undefined
            ? liveFeed.poll_suspended_reason || null
            : feedRecord.poll_suspended_reason || null;
        const nextSuspendedReason: string | null =
          nextErrorCount >= MAX_CONSECUTIVE_POLL_ERRORS
            ? 'error_limit'
            : liveSuspendedReason;
        db.prepare(
          `UPDATE feeds
           SET last_fetch_status = 'error',
               last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
               last_error = ?,
               error_count = ?,
               poll_suspended_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          completedAt,
          errorMessage,
          nextErrorCount,
          nextSuspendedReason,
          completedAt,
          feedId,
        );
        if (nextSuspendedReason) {
          cancelNonForcedFeedFetchJobs(feedId, completedAt);
        }
        return nextSuspendedReason;
      },
    });

    if (catchOutcome.canceled) {
      return makeCanceledIngestResult(catchOutcome.disabled);
    }
    const nextSuspendedReason = catchOutcome.result;
    recordAppError({
      source: 'feed.ingester.transaction',
      error: errorMessage,
      details: { feedId, sourceType, pollSuspendedReason: nextSuspendedReason },
    });
    return {
      success: false,
      articlesFound: 0,
      articlesNew: 0,
      error: errorMessage,
      ...(isPermanentSafeFetchError(err) || nextSuspendedReason
        ? { permanentFailure: true }
        : {}),
    };
  }
}

export function commitFetchedFeedResult(options: {
  feedId: string;
  fetchResult: FetchResult;
  logId?: string | null;
  startedAt?: number;
  now?: number | (() => number);
  expectedUrl?: string;
  customTitle?: boolean;
  fetchCountSinceChange?: number;
  migratedRedirect?: { url: string; redirectedFromUrl: string | null };
  recordHttpStatus?: number | null;
  faviconRetryAt?: number | null;
  archiveMode?: boolean;
  nextPageUrl?: string | null;
  nextPageOffset?: number;
  expectedNextPageUrl?: string | null;
  expectedNextPageOffset?: number;
  clearCursorIfNoNewArticles?: boolean;
}): IngestResult {
  const db = getDb();
  const { feedId, fetchResult } = options;
  const archiveMode = Boolean(options.archiveMode);
  const startedAt = options.startedAt ?? resolveNow(options.now);
  const supportsLifecycleColumns = hasFeedColumn('poll_suspended_reason');

  const coercedTitle = coerceText(fetchResult.title) || undefined;
  const coercedDescription = coerceText(fetchResult.description) || undefined;
  const normalizedFeedLanguage = normalizeBcp47Tag(fetchResult.language);
  const supportsFeedLanguage = hasFeedColumn('language');
  const validatedBlogrollUrl = normalizePublicBlogrollUrl(
    fetchResult.blogrollUrl,
  );
  const supportsFeedBlogrollUrl = hasFeedColumn('blogroll_url');
  const supportsFeedNextPageUrl = hasFeedColumn('next_page_url');
  const supportsFeedNextPageOffset = hasFeedColumn('next_page_offset');
  const supportsSourceMetadata = hasFeedColumn('source_metadata');
  const sanitizedNextPageUrl = (() => {
    const raw =
      options.nextPageUrl !== undefined
        ? options.nextPageUrl
        : fetchResult.nextPageUrl;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      if (parsed.username || parsed.password) return null;
      return parsed.href;
    } catch {
      return null;
    }
  })();
  const normalizedNextPageOffset =
    typeof options.nextPageOffset === 'number' &&
    Number.isInteger(options.nextPageOffset) &&
    options.nextPageOffset > 0
      ? options.nextPageOffset
      : 0;

  const metadataUpdates: string[] = [];
  const metadataValues: (string | number | null)[] = [];
  if (!archiveMode) {
    if (options.migratedRedirect) {
      metadataUpdates.push('url = ?');
      metadataValues.push(options.migratedRedirect.url);
      if (supportsLifecycleColumns) {
        metadataUpdates.push('redirected_from_url = ?');
        metadataValues.push(options.migratedRedirect.redirectedFromUrl);
      }
    }
    if (supportsLifecycleColumns) {
      metadataUpdates.push('poll_suspended_reason = NULL');
      if (options.recordHttpStatus !== undefined) {
        metadataUpdates.push('last_http_status = ?');
        metadataValues.push(options.recordHttpStatus);
      }
    }
    if (coercedTitle && !options.customTitle) {
      metadataUpdates.push('title = ?');
      metadataValues.push(coercedTitle);
    }
    if (coercedDescription) {
      metadataUpdates.push('description = ?');
      metadataValues.push(coercedDescription);
    }
    if (fetchResult.link) {
      metadataUpdates.push('site_url = ?');
      metadataValues.push(redactUrlCredentials(fetchResult.link));
    }
    if (fetchResult.imageUrl) {
      metadataUpdates.push('icon_url = ?');
      metadataValues.push(redactUrlCredentials(fetchResult.imageUrl));
    }
    if (supportsFeedLanguage) {
      metadataUpdates.push('language = ?');
      metadataValues.push(normalizedFeedLanguage);
    }
    if (supportsFeedBlogrollUrl && validatedBlogrollUrl) {
      metadataUpdates.push('blogroll_url = ?');
      metadataValues.push(validatedBlogrollUrl);
    }

    metadataUpdates.push('etag = ?', 'last_modified_header = ?');
    metadataValues.push(
      fetchResult.etag || null,
      fetchResult.lastModified || null,
    );
  }

  const newArticleIds: string[] = [];
  const webhookDispatches: Array<{
    articleId: string;
    payload: ArticleWebhookPayload;
  }> = [];
  const crawlQueuedArticleIds = new Set<string>();
  const crawlPendingArticleIds = new Set<string>();
  const deferredBodyPrefIds = new Set<string>();
  const aiQueuedArticleIds = new Set<string>();
  const healedToFullArticleIds = new Set<string>();
  let aiJobsQueued = 0;
  let healedJobsQueued = 0;
  const queueAi =
    !archiveMode && fetchResult.items.length > 0 && isAiProcessingConfigured();
  const supportsExternalUrl = hasArticleColumn('external_url');
  const supportsBodyOrigin = hasArticleColumn('body_origin');
  const supportsReadingTime = hasArticleColumn('reading_time_minutes');
  const supportsFeedContent = hasArticleColumn('feed_content');
  const supportsCssSelector = hasFeedColumn('css_selector');
  const supportsRemoveSelector = hasFeedColumn('remove_selector');
  const supportsUrlRewriteRules = hasFeedColumn('url_rewrite_rules');
  const supportsUseProxy = hasFeedColumn('use_proxy');
  const supportsSourceType = hasFeedColumn('source_type');
  const supportsDedupStrategy = hasFeedColumn('dedup_strategy');
  const supportsCommentsUrl = hasArticleColumn('comments_url');
  const supportsArticleLanguage = hasArticleColumn('language');
  const supportsEnclosureUrl = hasArticleColumn('enclosure_url');
  const supportsEnclosureType = hasArticleColumn('enclosure_type');
  const supportsEnclosureKind = hasArticleColumn('enclosure_kind');
  const supportsEnclosureLength = hasArticleColumn('enclosure_length');
  const supportsEnclosureDurationSeconds = hasArticleColumn(
    'enclosure_duration_seconds',
  );
  const supportsEnclosureChaptersUrl = hasArticleColumn(
    'enclosure_chapters_url',
  );
  const supportsEnclosureChaptersType = hasArticleColumn(
    'enclosure_chapters_type',
  );
  const supportsEnclosureTranscriptUrl = hasArticleColumn(
    'enclosure_transcript_url',
  );
  const supportsEnclosureTranscriptType = hasArticleColumn(
    'enclosure_transcript_type',
  );
  const supportsContentUpdatedAt = hasArticleColumn('content_updated_at');
  const supportsRevisionCount = hasArticleColumn('revision_count');
  const supportsArticleRevisions =
    supportsContentUpdatedAt && supportsRevisionCount;
  const supportsFetchFullText = hasFeedColumn('fetch_full_text');
  const supportsIgnoreEntryUpdates = hasFeedColumn('ignore_entry_updates');
  let commitTimestamp = startedAt;
  let aiPromptMutated = false;

  const ingestTx = db.transaction(() => {
    const batchFetchedAt = resolveNow(options.now);
    commitTimestamp = batchFetchedAt;
    return withBatchedPromptSnapshotWrites(db, batchFetchedAt, () => {
      let queueFullTextCrawl = false;
      let ignoreEntryUpdates: boolean;
      let isRedditFeed = false;
      let dedupStrategy: DedupStrategy = 'default';
      let crawlSettings = normalizeCrawlSettings({});
      let feedRemoveSelector = '';
      let currentFeedUrl: string;
      let currentFeedSourceMetadata: string | null;
      if (options.logId) {
        const state = isFetchLogStillActive(
          db,
          feedId,
          options.logId,
          options.expectedUrl,
          {
            includeFetchFullText: supportsFetchFullText,
            includeIgnoreEntryUpdates: supportsIgnoreEntryUpdates,
            includeCssSelector: supportsCssSelector,
            includeRemoveSelector: supportsRemoveSelector,
            includeUrlRewriteRules: supportsUrlRewriteRules,
            includeUseProxy: supportsUseProxy,
            includeSourceType: supportsSourceType,
            includeDedupStrategy: supportsDedupStrategy,
            includeSourceMetadata: supportsSourceMetadata,
          },
        );
        if (!state.active) {
          cancelFetchLogIfActive(
            db,
            feedId,
            options.logId,
            batchFetchedAt,
            state.feedExists,
          );
          return {
            canceled: true as const,
            disabled: state.disabled,
            articlesNew: 0,
          };
        }
        currentFeedUrl = state.url;
        currentFeedSourceMetadata = state.sourceMetadata;
        isRedditFeed = state.sourceType === 'reddit';
        dedupStrategy = state.dedupStrategy;
        crawlSettings = normalizeCrawlSettings({
          cssSelector: state.cssSelector,
          removeSelector: state.removeSelector,
          urlRewriteRules: state.urlRewriteRules,
          useProxy: state.useProxy,
        });
        feedRemoveSelector = (state.removeSelector || '').trim();
        queueFullTextCrawl = Boolean(
          !archiveMode && fetchResult.items.length > 0 && state.fetchFullText,
        );
        ignoreEntryUpdates = state.ignoreEntryUpdates;
      } else {
        const feedCrawlConfig = db
          .prepare(
            `SELECT url, enabled,
                  ${supportsFetchFullText ? 'fetch_full_text' : '0 AS fetch_full_text'},
                  ${supportsIgnoreEntryUpdates ? 'ignore_entry_updates' : '0 AS ignore_entry_updates'},
                  ${supportsCssSelector ? 'css_selector' : "'' AS css_selector"},
                  ${supportsRemoveSelector ? 'remove_selector' : "'' AS remove_selector"},
                  ${supportsUrlRewriteRules ? 'url_rewrite_rules' : "'' AS url_rewrite_rules"},
                  ${supportsUseProxy ? 'use_proxy' : '0 AS use_proxy'},
                  ${supportsSourceType ? 'source_type' : "'rss' AS source_type"},
                  ${supportsDedupStrategy ? 'dedup_strategy' : "'default' AS dedup_strategy"},
                  ${supportsFeedNextPageUrl ? 'next_page_url' : 'NULL AS next_page_url'},
                  ${supportsFeedNextPageOffset ? 'next_page_offset' : '0 AS next_page_offset'},
                  ${supportsSourceMetadata ? 'source_metadata' : 'NULL AS source_metadata'}
           FROM feeds WHERE id = ?`,
          )
          .get(feedId) as
          | {
              url: string;
              enabled: number | null;
              fetch_full_text: number | null;
              ignore_entry_updates: number | null;
              css_selector: string | null;
              remove_selector: string | null;
              url_rewrite_rules: string | null;
              use_proxy: number | null;
              source_type: string | null;
              dedup_strategy: string | null;
              next_page_url: string | null;
              next_page_offset: number | null;
              source_metadata: string | null;
            }
          | undefined;
        const currentFeedCursorOffset = feedCrawlConfig
          ? Math.max(
              0,
              Math.floor(Number(feedCrawlConfig.next_page_offset ?? 0)),
            )
          : 0;
        const cursorMismatch =
          feedCrawlConfig !== undefined &&
          ((options.expectedNextPageUrl !== undefined &&
            supportsFeedNextPageUrl &&
            (feedCrawlConfig.next_page_url ?? null) !==
              options.expectedNextPageUrl) ||
            (options.expectedNextPageOffset !== undefined &&
              supportsFeedNextPageOffset &&
              currentFeedCursorOffset !== options.expectedNextPageOffset));
        if (
          !feedCrawlConfig ||
          !feedCrawlConfig.enabled ||
          (options.expectedUrl !== undefined &&
            feedCrawlConfig.url !== options.expectedUrl) ||
          cursorMismatch
        ) {
          return {
            canceled: true as const,
            disabled: Boolean(feedCrawlConfig && !feedCrawlConfig.enabled),
            articlesNew: 0,
          };
        }
        currentFeedUrl = feedCrawlConfig.url;
        currentFeedSourceMetadata = feedCrawlConfig.source_metadata ?? null;
        isRedditFeed = feedCrawlConfig.source_type === 'reddit';
        dedupStrategy = normalizeDedupStrategy(feedCrawlConfig.dedup_strategy);
        crawlSettings = normalizeCrawlSettings({
          cssSelector: feedCrawlConfig.css_selector,
          removeSelector: feedCrawlConfig.remove_selector,
          urlRewriteRules: feedCrawlConfig.url_rewrite_rules,
          useProxy: feedCrawlConfig.use_proxy,
        });
        feedRemoveSelector = (feedCrawlConfig.remove_selector || '').trim();
        const liveFeed = feedCrawlConfig;
        if (
          options.expectedUrl !== undefined &&
          (!liveFeed ||
            !liveFeed.enabled ||
            liveFeed.url !== options.expectedUrl)
        ) {
          return {
            canceled: true as const,
            disabled: Boolean(liveFeed && !liveFeed.enabled),
          };
        }
        queueFullTextCrawl = Boolean(
          !archiveMode &&
          supportsFetchFullText &&
          fetchResult.items.length > 0 &&
          liveFeed?.enabled &&
          liveFeed?.fetch_full_text,
        );
        ignoreEntryUpdates = Boolean(
          supportsIgnoreEntryUpdates && liveFeed?.ignore_entry_updates,
        );
      }

      const logId = archiveMode ? null : (options.logId ?? crypto.randomUUID());
      if (!archiveMode && !options.logId && logId) {
        db.prepare(
          'INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(logId, feedId, 'fetching', startedAt, startedAt);
      }

      let articlesNew = 0;
      type ExistingArticle = {
        id: string;
        url: string;
        guid: string | null;
        title: string | null;
        summary: string | null;
        image_url: string | null;
        content_length_lower: number | null;
        content_length_upper: number | null;
        has_content: number;
        has_summary: number;
        read: number;
        saved: number;
        hidden: number;
        rejected: number;
        thumbs_down: number;
        author: string | null;
        categories: string | null;
        external_url: string | null;
        body_origin: string | null;
        comments_url: string | null;
        language: string | null;
        enclosure_url: string | null;
        enclosure_type: string | null;
        enclosure_kind: string | null;
        enclosure_length: number | null;
        enclosure_duration_seconds: number | null;
        enclosure_chapters_url: string | null;
        enclosure_chapters_type: string | null;
        enclosure_transcript_url: string | null;
        enclosure_transcript_type: string | null;
        revision_count: number;
      };

      const existingRows = db
        .prepare(
          `
          SELECT id, url, guid, title, summary, image_url,
                 length(content) AS content_length_lower,
                 length(CAST(content AS BLOB)) AS content_length_upper,
                 CASE WHEN content IS NOT NULL
                            AND length(CAST(content AS BLOB)) > 0
                      THEN 1 ELSE 0 END AS has_content,
                 CASE WHEN summary IS NOT NULL
                            AND length(CAST(summary AS BLOB)) > 0
                      THEN 1 ELSE 0 END AS has_summary,
                 COALESCE(read, 0) AS read,
                 COALESCE(saved, 0) AS saved,
                 COALESCE(hidden, 0) AS hidden,
                 COALESCE(rejected, 0) AS rejected,
                 COALESCE(thumbs_down, 0) AS thumbs_down,
                 author, categories,
                 ${supportsExternalUrl ? 'external_url' : "'' AS external_url"},
                 ${supportsBodyOrigin ? 'body_origin' : "'' AS body_origin"},
                 ${supportsCommentsUrl ? 'comments_url' : "'' AS comments_url"},
                 ${supportsArticleLanguage ? 'language' : 'NULL AS language'},
                 ${supportsEnclosureUrl ? 'enclosure_url' : 'NULL AS enclosure_url'},
                 ${supportsEnclosureType ? 'enclosure_type' : 'NULL AS enclosure_type'},
                 ${supportsEnclosureKind ? 'enclosure_kind' : 'NULL AS enclosure_kind'},
                 ${supportsEnclosureLength ? 'enclosure_length' : 'NULL AS enclosure_length'},
                 ${supportsEnclosureDurationSeconds ? 'enclosure_duration_seconds' : 'NULL AS enclosure_duration_seconds'},
                 ${supportsEnclosureChaptersUrl ? 'enclosure_chapters_url' : 'NULL AS enclosure_chapters_url'},
                 ${supportsEnclosureChaptersType ? 'enclosure_chapters_type' : 'NULL AS enclosure_chapters_type'},
                 ${supportsEnclosureTranscriptUrl ? 'enclosure_transcript_url' : 'NULL AS enclosure_transcript_url'},
                 ${supportsEnclosureTranscriptType ? 'enclosure_transcript_type' : 'NULL AS enclosure_transcript_type'},
                 ${supportsRevisionCount ? 'COALESCE(revision_count, 0)' : '0'} AS revision_count
          FROM articles WHERE feed_id = ?
        `,
        )
        .all(feedId) as ExistingArticle[];
      const readExistingContent = db.prepare(
        'SELECT content FROM articles WHERE id = ?',
      );
      let revisionStatementsReady: boolean | null = null;
      let revisionStatements: {
        insert: (
          id: string,
          articleId: string,
          title: string,
          summary: string,
          content: string,
          capturedAt: number,
        ) => void;
        prune: (articleId: string, limit: number) => void;
      } | null = null;
      const getRevisionStatements = () => {
        if (!supportsArticleRevisions) return null;
        if (revisionStatementsReady !== null) return revisionStatements;
        const hasTable = Boolean(
          db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'article_revisions'",
            )
            .get(),
        );
        if (!hasTable) {
          revisionStatementsReady = false;
          revisionStatements = null;
          return null;
        }
        const insertStmt = db.prepare(
          `INSERT INTO article_revisions (id, article_id, title, summary, content, captured_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const pruneStmt = db.prepare(
          `DELETE FROM article_revisions
           WHERE article_id = ?
             AND id NOT IN (
               SELECT id FROM article_revisions
               WHERE article_id = ?
               ORDER BY captured_at DESC, rowid DESC
               LIMIT ?
             )`,
        );
        revisionStatements = {
          insert: (id, articleId, title, summary, content, capturedAt) => {
            insertStmt.run(id, articleId, title, summary, content, capturedAt);
          },
          prune: (articleId, limit) => {
            pruneStmt.run(articleId, articleId, limit);
          },
        };
        revisionStatementsReady = true;
        return revisionStatements;
      };
      const hasUpgradedCrawlJob = db.prepare(
        `SELECT 1 FROM jobs
       WHERE type = 'article_crawl'
         AND status = 'completed'
         AND json_valid(payload) = 1
         AND json_extract(payload, '$.articleId') = ?
         AND json_valid(result) = 1
         AND json_extract(result, '$.upgraded') = 1
       LIMIT 1`,
      );
      const clearUpgradedCrawlJobFlag = db.prepare(
        `UPDATE jobs
       SET result = json_set(
         CASE WHEN json_valid(result) = 1 THEN result ELSE '{}' END,
         '$.upgraded',
         json('false')
       )
       WHERE type = 'article_crawl'
         AND status = 'completed'
         AND json_valid(payload) = 1
         AND json_extract(payload, '$.articleId') = ?`,
      );
      const cancelQueuedArticleWork = db.prepare(
        `DELETE FROM jobs
       WHERE status = 'queued'
         AND type IN ('article_crawl', 'ai_process')
         AND json_valid(payload) = 1
         AND json_extract(payload, '$.articleId') = ?`,
      );
      const cancelNonForcedQueuedArticleCrawl = db.prepare(
        `DELETE FROM jobs
       WHERE status = 'queued'
         AND type = 'article_crawl'
         AND json_valid(payload) = 1
         AND json_extract(payload, '$.articleId') = ?
         AND COALESCE(json_extract(payload, '$.force'), 0) NOT IN (1, true)
         AND COALESCE(json_extract(payload, '$.forceOverwrite'), 0) NOT IN (1, true)`,
      );
      const stampLegacySettledCrawlUrlStmt = db.prepare(
        `UPDATE jobs
       SET payload = json_set(payload, '$.articleUrl', ?)
       WHERE type = 'article_crawl'
         AND status IN ('completed', 'failed')
         AND json_valid(payload) = 1
         AND json_extract(payload, '$.articleId') = ?
         AND TRIM(COALESCE(json_extract(payload, '$.articleUrl'), '')) = ''`,
      );
      const stampLegacySettledCrawlUrl = (
        articleId: string,
        previousUrl: string,
      ): void => {
        const trimmed = previousUrl.trim();
        if (!trimmed) return;
        stampLegacySettledCrawlUrlStmt.run(trimmed, articleId);
      };
      const normalizeTitleKey = (value: string | null | undefined): string =>
        (value || '').trim().toLowerCase();
      const titlesMatch = (
        a: string | null | undefined,
        b: string | undefined,
      ) => normalizeTitleKey(a) === normalizeTitleKey(b);
      const isPlaceholderTitle = (
        value: string | null | undefined,
      ): boolean => {
        const key = normalizeTitleKey(value);
        return !key || key === 'untitled';
      };

      const existingByUrl = new Map<string, ExistingArticle[]>();
      const existingByTitle = new Map<string, ExistingArticle[]>();
      const existingByGuid = new Map<string, ExistingArticle>();
      const existingByRedditLegacySuffix = new Map<string, ExistingArticle>();
      const existingCanonicalRedditSuffixes = new Set<string>();
      const existingById = new Map<string, ExistingArticle>();
      const addToUrlIndex = (normalizedUrl: string, row: ExistingArticle) => {
        if (!normalizedUrl) return;
        const list = existingByUrl.get(normalizedUrl);
        if (list) {
          if (!list.includes(row)) list.push(row);
        } else {
          existingByUrl.set(normalizedUrl, [row]);
        }
      };
      const removeFromUrlIndex = (
        normalizedUrl: string,
        row: ExistingArticle,
      ) => {
        if (!normalizedUrl) return;
        const list = existingByUrl.get(normalizedUrl);
        if (!list) return;
        const next = list.filter((candidate) => candidate !== row);
        if (next.length) existingByUrl.set(normalizedUrl, next);
        else existingByUrl.delete(normalizedUrl);
      };
      const addToTitleIndex = (
        title: string | null | undefined,
        row: ExistingArticle,
      ) => {
        if (isPlaceholderTitle(title)) return;
        const titleKey = normalizeTitleKey(title);
        const list = existingByTitle.get(titleKey);
        if (list) {
          if (!list.includes(row)) list.push(row);
        } else {
          existingByTitle.set(titleKey, [row]);
        }
      };
      const removeFromTitleIndex = (
        title: string | null | undefined,
        row: ExistingArticle,
      ) => {
        if (isPlaceholderTitle(title)) return;
        const titleKey = normalizeTitleKey(title);
        const list = existingByTitle.get(titleKey);
        if (!list) return;
        const next = list.filter((candidate) => candidate !== row);
        if (next.length) existingByTitle.set(titleKey, next);
        else existingByTitle.delete(titleKey);
      };

      for (const row of existingRows) {
        existingById.set(row.id, row);
        addToUrlIndex(normalizeArticleUrl(row.url), row);
        if (dedupStrategy === 'title') {
          addToTitleIndex(row.title, row);
        }
        const guid = normalizeGuid(row.guid || undefined);
        if (guid) {
          if (!existingByGuid.has(guid)) existingByGuid.set(guid, row);
          const canonicalSuffix = getRedditCanonicalIdSuffix(guid);
          if (canonicalSuffix) {
            existingCanonicalRedditSuffixes.add(canonicalSuffix);
          }
          const legacySuffix = getRedditLegacyIdSuffix(guid);
          if (legacySuffix && !existingByRedditLegacySuffix.has(legacySuffix)) {
            existingByRedditLegacySuffix.set(legacySuffix, row);
          }
        }
      }

      const nonUniqueGuids = new Set<string>();
      if (dedupStrategy === 'default') {
        const guidToUrls = new Map<string, Set<string>>();
        const guidToTitles = new Map<string, Set<string>>();
        const urlToItems = new Map<
          string,
          Array<{ rawGuid: string; title: string }>
        >();
        for (const item of fetchResult.items) {
          if (!item.url) continue;
          const rawGuid = normalizeGuid(item.guid);
          const normalizedUrl = normalizeArticleUrl(item.url);
          if (!normalizedUrl) continue;
          let itemsAtUrl = urlToItems.get(normalizedUrl);
          if (!itemsAtUrl) {
            itemsAtUrl = [];
            urlToItems.set(normalizedUrl, itemsAtUrl);
          }
          itemsAtUrl.push({ rawGuid, title: item.title || '' });
          if (!rawGuid) continue;
          let urls = guidToUrls.get(rawGuid);
          if (!urls) {
            urls = new Set();
            guidToUrls.set(rawGuid, urls);
          }
          urls.add(normalizedUrl);
          let titles = guidToTitles.get(rawGuid);
          if (!titles) {
            titles = new Set();
            guidToTitles.set(rawGuid, titles);
          }
          titles.add(normalizeTitleKey(item.title));
        }
        const isPermalinkSlugEdit = (
          existingUrl: string,
          incomingUrl: string,
        ): boolean => {
          try {
            const parsedExisting = new URL(existingUrl);
            const parsedIncoming = new URL(incomingUrl);
            if (parsedExisting.origin !== parsedIncoming.origin) return false;
            const pathA = parsedExisting.pathname.replace(/\/+$/, '');
            const pathB = parsedIncoming.pathname.replace(/\/+$/, '');
            if (!pathA || !pathB || pathA === pathB) return false;
            const [shorter, longer] =
              pathA.length < pathB.length ? [pathA, pathB] : [pathB, pathA];
            if (!longer.startsWith(shorter)) return false;
            const nextChar = longer[shorter.length];
            return nextChar === '-' || nextChar === '_';
          } catch {
            return false;
          }
        };

        for (const [candidateGuid, urls] of guidToUrls) {
          const titles = guidToTitles.get(candidateGuid);
          if (urls.size > 1 || (titles && titles.size > 1)) {
            nonUniqueGuids.add(candidateGuid);
            continue;
          }
          const existing = existingByGuid.get(candidateGuid);
          if (!existing) {
            const demotedByArticleId = existingById.get(
              generateArticleId(feedId, '', '', candidateGuid),
            );
            const demotedByLegacyId = existingById.get(
              legacyArticleId('', '', candidateGuid),
            );
            if (
              (demotedByArticleId &&
                !normalizeGuid(demotedByArticleId.guid || undefined)) ||
              (demotedByLegacyId &&
                !normalizeGuid(demotedByLegacyId.guid || undefined))
            ) {
              nonUniqueGuids.add(candidateGuid);
            }
            continue;
          }
          const existingUrl = normalizeArticleUrl(existing.url);
          const incomingUrl = urls.values().next().value;
          const incomingTitle = titles?.values().next().value ?? '';
          if (
            incomingUrl &&
            existingUrl !== incomingUrl &&
            normalizeTitleKey(existing.title) !== incomingTitle &&
            !isPermalinkSlugEdit(existingUrl, incomingUrl)
          ) {
            const hasRotatingHandoff = Boolean(
              urlToItems
                .get(existingUrl)
                ?.some(
                  (handoff) =>
                    handoff.rawGuid !== candidateGuid &&
                    !titlesMatch(existing.title, handoff.title),
                ),
            );
            if (!hasRotatingHandoff) {
              nonUniqueGuids.add(candidateGuid);
            }
          }
        }
        if (nonUniqueGuids.size > 0) {
          const hasNoguidCollision = db.prepare(
            "SELECT id FROM articles WHERE feed_id = ? AND url = ? AND LOWER(TRIM(title)) = LOWER(TRIM(?)) AND id != ? AND (guid IS NULL OR guid = '') LIMIT 1",
          );
          const clearArticleGuid = db.prepare(
            "UPDATE articles SET guid = '' WHERE id = ?",
          );
          for (const row of existingRows) {
            const rowGuid = normalizeGuid(row.guid || undefined);
            if (!rowGuid || !nonUniqueGuids.has(rowGuid)) continue;
            const collision = hasNoguidCollision.get(
              feedId,
              row.url,
              row.title || '',
              row.id,
            ) as { id: string } | undefined;
            if (!collision) {
              clearArticleGuid.run(row.id);
              row.guid = '';
            }
          }
          for (const candidateGuid of nonUniqueGuids) {
            existingByGuid.delete(candidateGuid);
            const legacySuffix = getRedditLegacyIdSuffix(candidateGuid);
            if (legacySuffix) {
              const mapped = existingByRedditLegacySuffix.get(legacySuffix);
              if (mapped && !normalizeGuid(mapped.guid || undefined)) {
                existingByRedditLegacySuffix.delete(legacySuffix);
              }
            }
          }
        }
      }

      type PreparedItem = {
        item: (typeof fetchResult.items)[number];
        itemIndex: number;
        normalizedUrl: string;
        guid: string;
        articleId: string;
        legacyId: string;
      };

      const seenGuidsInFetch = new Set<string>();
      const seenBatchKeysInFetch = new Set<string>();
      const preparedItems: PreparedItem[] = [];
      for (
        let itemIndex = 0;
        itemIndex < fetchResult.items.length;
        itemIndex++
      ) {
        const item = fetchResult.items[itemIndex];
        if (!item.url) continue;
        const normalizedUrl = normalizeArticleUrl(item.url);
        const rawGuid = normalizeGuid(item.guid);
        const guid =
          dedupStrategy === 'default'
            ? rawGuid && !nonUniqueGuids.has(rawGuid)
              ? rawGuid
              : ''
            : rawGuid;
        if (dedupStrategy === 'default') {
          if (guid) {
            if (seenGuidsInFetch.has(guid)) continue;
            seenGuidsInFetch.add(guid);
          }
        } else if (dedupStrategy === 'url') {
          if (seenBatchKeysInFetch.has(normalizedUrl)) continue;
          seenBatchKeysInFetch.add(normalizedUrl);
        } else if (dedupStrategy === 'title') {
          const batchKey = !isPlaceholderTitle(item.title)
            ? `title:${normalizeTitleKey(item.title)}`
            : `url:${normalizedUrl}`;
          if (seenBatchKeysInFetch.has(batchKey)) continue;
          seenBatchKeysInFetch.add(batchKey);
        } else if (dedupStrategy === 'url_and_title') {
          const batchKey = `${normalizedUrl}\0${normalizeTitleKey(item.title)}`;
          if (seenBatchKeysInFetch.has(batchKey)) continue;
          seenBatchKeysInFetch.add(batchKey);
        }
        const articleId = generateArticleId(
          feedId,
          normalizedUrl,
          item.title,
          guid,
          dedupStrategy,
        );
        const legacyId = legacyArticleId(item.url, item.title, guid);
        preparedItems.push({
          item,
          itemIndex,
          normalizedUrl,
          guid,
          articleId,
          legacyId,
        });
      }

      const findUrlMatch = (
        normalizedUrl: string,
        title: string,
        guid: string,
      ): ExistingArticle | undefined => {
        const candidates = existingByUrl.get(normalizedUrl);
        if (!candidates?.length) return undefined;
        if (guid) {
          return (
            candidates.find(
              (candidate) =>
                !normalizeGuid(candidate.guid || undefined) &&
                titlesMatch(candidate.title, title),
            ) ||
            candidates.find(
              (candidate) =>
                normalizeGuid(candidate.guid || undefined) !== guid &&
                titlesMatch(candidate.title, title),
            ) ||
            (!isPlaceholderTitle(title)
              ? candidates.find(
                  (candidate) =>
                    !normalizeGuid(candidate.guid || undefined) &&
                    isPlaceholderTitle(candidate.title),
                )
              : undefined)
          );
        }
        return (
          candidates.find(
            (candidate) =>
              !normalizeGuid(candidate.guid || undefined) &&
              titlesMatch(candidate.title, title),
          ) ||
          candidates.find((candidate) => titlesMatch(candidate.title, title)) ||
          (!isPlaceholderTitle(title)
            ? candidates.find(
                (candidate) =>
                  !normalizeGuid(candidate.guid || undefined) &&
                  isPlaceholderTitle(candidate.title),
              )
            : undefined)
        );
      };

      const readExistingAiMeta = db.prepare(
        'SELECT id, created_at, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      );

      const findGuidMatch = (guid: string): ExistingArticle | undefined => {
        const exact = existingByGuid.get(guid);
        if (exact) return exact;

        const canonicalSuffix = getRedditCanonicalIdSuffix(guid);
        if (
          canonicalSuffix &&
          !existingCanonicalRedditSuffixes.has(canonicalSuffix)
        ) {
          const legacyRow = existingByRedditLegacySuffix.get(canonicalSuffix);
          if (
            legacyRow &&
            getRedditLegacyIdSuffix(
              normalizeGuid(legacyRow.guid || undefined),
            ) === canonicalSuffix
          ) {
            return legacyRow;
          }
        }

        const legacySuffix = getRedditLegacyIdSuffix(guid);
        if (legacySuffix) {
          return (
            existingByGuid.get(`t3_${legacySuffix}`) ||
            existingByGuid.get(`t1_${legacySuffix}`)
          );
        }

        return undefined;
      };

      const findExistingByIdForGuidItem = (
        prepared: PreparedItem,
      ): ExistingArticle | undefined => {
        const byArticleId = existingById.get(prepared.articleId);
        if (byArticleId && normalizeGuid(byArticleId.guid || undefined)) {
          return byArticleId;
        }
        const byLegacyId = existingById.get(prepared.legacyId);
        if (byLegacyId && normalizeGuid(byLegacyId.guid || undefined)) {
          return byLegacyId;
        }
        return undefined;
      };

      const placeholderUrlsInFetch = new Set(
        preparedItems
          .filter((prepared) => isPlaceholderTitle(prepared.item.title))
          .map((prepared) => prepared.normalizedUrl),
      );

      // From the raw items: same-title duplicates never reach preparedItems.
      const urlsInFetch = new Set(
        fetchResult.items
          .filter((item) => item.url)
          .map((item) => normalizeArticleUrl(item.url)),
      );

      // Title dedup only: without a shared GUID, trust a match just when it is at the same URL,
      // and never let an untitled item speak for a titled article. Call before reconciling.
      const isUnverifiedTitleMatch = (
        existing: ExistingArticle,
        prepared: PreparedItem,
      ): boolean =>
        dedupStrategy === 'title' &&
        !(
          prepared.guid &&
          normalizeGuid(existing.guid || undefined) === prepared.guid
        ) &&
        (normalizeArticleUrl(existing.url) !== prepared.normalizedUrl ||
          (isPlaceholderTitle(prepared.item.title) &&
            !isPlaceholderTitle(existing.title)));

      // Default dedup only: after republication adopts a new URL/GUID on the original
      // deterministic row ID, a stale poll carrying the replaced URL still matches by ID.
      // Skip reconciliation unless the URL still matches or both items share a GUID
      // (including Reddit legacy/canonical GUID aliases).
      const isStaleIdFallbackMatch = (
        existing: ExistingArticle,
        prepared: PreparedItem,
      ): boolean => {
        if (dedupStrategy !== 'default') return false;
        if (normalizeArticleUrl(existing.url) === prepared.normalizedUrl) {
          return false;
        }
        const existingGuid = normalizeGuid(existing.guid || undefined);
        if (
          prepared.guid &&
          existingGuid &&
          (existingGuid === prepared.guid ||
            areRedditGuidAliases(existingGuid, prepared.guid))
        ) {
          return false;
        }
        return true;
      };

      const findStrategyMatch = (
        prepared: PreparedItem,
        phase: 'initial' | 'deferred',
      ): ExistingArticle | undefined => {
        if (dedupStrategy === 'url') {
          const candidates = existingByUrl.get(prepared.normalizedUrl);
          if (candidates?.length) {
            return (
              candidates.find((candidate) =>
                titlesMatch(candidate.title, prepared.item.title),
              ) || candidates[0]
            );
          }
          return existingById.get(prepared.articleId);
        }
        if (dedupStrategy === 'title') {
          if (!isPlaceholderTitle(prepared.item.title)) {
            const candidates = existingByTitle.get(
              normalizeTitleKey(prepared.item.title),
            );
            if (candidates?.length) {
              return (
                candidates.find(
                  (candidate) =>
                    normalizeArticleUrl(candidate.url) ===
                    prepared.normalizedUrl,
                ) || candidates[0]
              );
            }
            return (
              existingById.get(prepared.articleId) ||
              (placeholderUrlsInFetch.has(prepared.normalizedUrl)
                ? undefined
                : existingByUrl
                    .get(prepared.normalizedUrl)
                    ?.find((candidate) => isPlaceholderTitle(candidate.title)))
            );
          }
          const urlCandidates = existingByUrl.get(prepared.normalizedUrl);
          return (
            urlCandidates?.find((candidate) =>
              isPlaceholderTitle(candidate.title),
            ) ||
            urlCandidates?.[0] ||
            existingById.get(prepared.articleId)
          );
        }
        if (dedupStrategy === 'url_and_title') {
          const candidates = existingByUrl.get(prepared.normalizedUrl);
          return (
            candidates?.find((candidate) =>
              titlesMatch(candidate.title, prepared.item.title),
            ) || existingById.get(prepared.articleId)
          );
        }
        if (phase === 'initial') {
          return prepared.guid
            ? findGuidMatch(prepared.guid) ||
                findExistingByIdForGuidItem(prepared) ||
                findUrlMatch(
                  prepared.normalizedUrl,
                  prepared.item.title,
                  prepared.guid,
                )
            : findUrlMatch(
                prepared.normalizedUrl,
                prepared.item.title,
                prepared.guid,
              ) ||
                existingById.get(prepared.articleId) ||
                existingById.get(prepared.legacyId);
        }
        return (
          findUrlMatch(
            prepared.normalizedUrl,
            prepared.item.title,
            prepared.guid,
          ) ||
          (prepared.guid
            ? findExistingByIdForGuidItem(prepared)
            : existingById.get(prepared.articleId) ||
              existingById.get(prepared.legacyId))
        );
      };

      const matchedPairs: Array<{
        existing: ExistingArticle;
        prepared: PreparedItem;
      }> = [];
      for (const prepared of preparedItems) {
        const match = findStrategyMatch(prepared, 'initial');
        if (match) {
          matchedPairs.push({ existing: match, prepared });
        }
      }

      const canApplyGuidBodyEdit = (
        existing: ExistingArticle,
        candidateItem: PreparedItem['item'],
        candidateRawBodies: ReturnType<typeof getRawFetchedItemBodies>,
      ): boolean => {
        if (isRedditFeed) return false;
        if (existing.saved && existing.has_content) return false;
        if (existing.body_origin === 'crawled') return false;
        const candidateSummary = candidateRawBodies
          ? candidateRawBodies.rawSummary
          : candidateItem.summary || '';
        const candidateContent = candidateRawBodies
          ? candidateRawBodies.rawContent
          : candidateItem.content || '';
        const candidateOrigin = resolveArticleBodyOrigin({
          bodyOrigin: candidateItem.bodyOrigin,
          summary: candidateSummary,
          content: candidateContent,
        });
        if (candidateOrigin === 'summary') {
          const existingSummary = existing.summary || '';
          if (
            candidateRawBodies &&
            candidateSummary === existingSummary &&
            existing.has_content
          ) {
            return false;
          }
          const lowerLen = Number(existing.content_length_lower || 0);
          if (lowerLen > existingSummary.length + 50) {
            if (
              supportsBodyOrigin &&
              (!existing.body_origin || existing.body_origin === 'empty')
            ) {
              return false;
            }
            const candidatePlain = stripHtml(candidateSummary).trim();
            const existingPlain = stripHtml(existingSummary).trim();
            if (
              candidatePlain === existingPlain ||
              /^(?:points|score)\s*:\s*\d+\b/i.test(candidatePlain)
            ) {
              return false;
            }
          }
        }
        return true;
      };

      const storedContentById = new Map<string, string | null>();
      const contentPreloadIds = new Set<string>();
      for (const { existing, prepared } of matchedPairs) {
        if (isStaleIdFallbackMatch(existing, prepared)) {
          continue;
        }
        if (
          queueFullTextCrawl &&
          !isArticleBodyOrigin(existing.body_origin) &&
          !existing.hidden &&
          !existing.rejected &&
          !existing.thumbs_down &&
          !existing.read
        ) {
          contentPreloadIds.add(existing.id);
          continue;
        }
        if (
          supportsBodyOrigin &&
          !existing.read &&
          !(existing.saved && (existing.has_content || existing.has_summary)) &&
          existing.body_origin !== 'crawled' &&
          existing.has_content &&
          (!isArticleBodyOrigin(existing.body_origin) ||
            existing.body_origin !== (prepared.item.bodyOrigin ?? ''))
        ) {
          contentPreloadIds.add(existing.id);
          continue;
        }
        const rawBodies = getRawFetchedItemBodies(prepared.item);
        const hasCandidateContent = rawBodies
          ? Boolean(rawBodies.rawContent)
          : Boolean(prepared.item.content);
        if (
          hasCandidateContent &&
          !(existing.saved && existing.has_content) &&
          existing.has_content &&
          !isUnverifiedTitleMatch(existing, prepared)
        ) {
          const isPreloadGuidMatch =
            Boolean(prepared.guid) &&
            normalizeGuid(existing.guid || undefined) === prepared.guid;
          const isPreloadRedditCanonicalGuid = Boolean(
            prepared.guid && getRedditCanonicalIdSuffix(prepared.guid),
          );
          if (
            (isPreloadGuidMatch || dedupStrategy !== 'default') &&
            !isPreloadRedditCanonicalGuid &&
            canApplyGuidBodyEdit(existing, prepared.item, rawBodies)
          ) {
            contentPreloadIds.add(existing.id);
            continue;
          }
          const lowerLength = Number(existing.content_length_lower || 0);
          const candidateRaw = rawBodies
            ? rawBodies.rawContent
            : prepared.item.content!;
          const tagCount = rawBodies
            ? candidateRaw.match(/<(?:a|img|source)\b/gi)?.length || 0
            : 0;
          const maxPossibleLen = rawBodies
            ? candidateRaw.length +
              tagCount * (rawBodies.contentBase.length + 50)
            : candidateRaw.length;
          const hasSelectorRule = Boolean(
            crawlSettings.cssSelector || crawlSettings.removeSelector,
          );
          if (
            !(existing.body_origin === 'crawled' && hasSelectorRule) &&
            (maxPossibleLen > lowerLength + 50 ||
              (candidateRaw.length !== lowerLength &&
                hasArticleAnalysisText(null, candidateRaw)))
          ) {
            contentPreloadIds.add(existing.id);
          }
        }
      }

      if (contentPreloadIds.size > 0) {
        const preloadList = [...contentPreloadIds];
        for (
          let offset = 0;
          offset < preloadList.length;
          offset += ARTICLE_SELECT_CHUNK_SIZE
        ) {
          const chunk = preloadList.slice(
            offset,
            offset + ARTICLE_SELECT_CHUNK_SIZE,
          );
          const rows = db
            .prepare(
              `SELECT id, content FROM articles WHERE id IN (${chunk.map(() => '?').join(', ')})`,
            )
            .all(...chunk) as Array<{ id: string; content: string | null }>;
          for (const row of rows) {
            storedContentById.set(row.id, row.content ?? null);
          }
        }
      }

      const crawlCandidateIds: string[] = [];
      const aiCandidateIds: string[] = [];

      const reconcileExisting = (
        existing: ExistingArticle,
        prepared: PreparedItem,
      ) => {
        if (isStaleIdFallbackMatch(existing, prepared)) {
          return;
        }
        const { item, normalizedUrl, guid } = prepared;
        const rawBodies = getRawFetchedItemBodies(item);
        let needsUpdate = false;
        let textOrMetaMutated = false;
        let upgradedLegacyRedditGuid = false;
        const prevTitle = existing.title;
        const prevAuthor = existing.author;
        const prevCategories = existing.categories;
        const prevSummary = existing.summary;
        const articleUpdates: string[] = [];
        const params: unknown[] = [];

        const getStoredContent = (): string | null => {
          if (!storedContentById.has(existing.id)) {
            const row = readExistingContent.get(existing.id) as
              { content: string | null } | undefined;
            storedContentById.set(existing.id, row?.content ?? null);
          }
          return storedContentById.get(existing.id) ?? null;
        };

        const isUnverified = isUnverifiedTitleMatch(existing, prepared);
        // The stored article is still in the feed itself, so this item must not take its identity.
        const keepsIdentity =
          isUnverified && urlsInFetch.has(normalizeArticleUrl(existing.url));
        const existingGuidBefore = normalizeGuid(existing.guid || undefined);
        const effectiveGuid = existingGuidBefore || guid;
        const prevCrawlTargetUrl = resolveArticleCrawlTargetUrl(existing);
        if (existing.url !== normalizedUrl && !keepsIdentity) {
          const urlCollision = effectiveGuid
            ? undefined
            : (db
                .prepare(
                  "SELECT id FROM articles WHERE feed_id = ? AND url = ? AND LOWER(TRIM(title)) = LOWER(TRIM(?)) AND id != ? AND (guid IS NULL OR guid = '')",
                )
                .get(
                  feedId,
                  normalizedUrl,
                  existing.title || '',
                  existing.id,
                ) as { id: string } | undefined);
          if (!urlCollision) {
            const oldNormalizedUrl = normalizeArticleUrl(existing.url);
            articleUpdates.push('url = ?');
            params.push(normalizedUrl);
            needsUpdate = true;
            removeFromUrlIndex(oldNormalizedUrl, existing);
            existing.url = normalizedUrl;
            addToUrlIndex(normalizedUrl, existing);
          }
        }

        if (!existingGuidBefore && guid && !keepsIdentity) {
          articleUpdates.push('guid = ?');
          params.push(guid);
          needsUpdate = true;
          existing.guid = guid;
          existingByGuid.set(guid, existing);
          const canonicalSuffix = getRedditCanonicalIdSuffix(guid);
          if (canonicalSuffix) {
            existingCanonicalRedditSuffixes.add(canonicalSuffix);
          }
        } else if (
          existingGuidBefore &&
          guid &&
          getRedditLegacyIdSuffix(existingGuidBefore) &&
          getRedditCanonicalIdSuffix(guid) &&
          areRedditGuidAliases(existingGuidBefore, guid)
        ) {
          upgradedLegacyRedditGuid = true;
          const legacySuffix = getRedditLegacyIdSuffix(existingGuidBefore)!;
          articleUpdates.push('guid = ?');
          params.push(guid);
          needsUpdate = true;
          existingByGuid.delete(existingGuidBefore);
          existingByRedditLegacySuffix.delete(legacySuffix);
          existing.guid = guid;
          existingByGuid.set(guid, existing);
          existingCanonicalRedditSuffixes.add(legacySuffix);
        }

        const isPopulatedGuidMatch =
          Boolean(guid) && normalizeGuid(existing.guid || undefined) === guid;
        const isAuthoritativeMatch =
          !isUnverified &&
          (isPopulatedGuidMatch || dedupStrategy !== 'default');
        const isRedditCanonicalGuid = Boolean(
          guid && getRedditCanonicalIdSuffix(guid),
        );
        const isNonRedditAuthoritativeMatch =
          isAuthoritativeMatch && !isRedditFeed && !isRedditCanonicalGuid;

        if (
          Boolean(item.title) &&
          item.title !== existing.title &&
          (isPlaceholderTitle(existing.title) ||
            (isPopulatedGuidMatch && !isUnverified) ||
            (dedupStrategy !== 'default' && !isPlaceholderTitle(item.title)))
        ) {
          const titleCollision = effectiveGuid
            ? undefined
            : (db
                .prepare(
                  "SELECT id FROM articles WHERE feed_id = ? AND url = ? AND LOWER(TRIM(title)) = LOWER(TRIM(?)) AND id != ? AND (guid IS NULL OR guid = '')",
                )
                .get(feedId, existing.url, item.title, existing.id) as
                { id: string } | undefined);
          if (!titleCollision) {
            if (dedupStrategy === 'title') {
              removeFromTitleIndex(existing.title, existing);
            }
            articleUpdates.push('title = ?');
            params.push(item.title);
            existing.title = item.title;
            if (dedupStrategy === 'title') {
              addToTitleIndex(item.title, existing);
            }
            needsUpdate = true;
            textOrMetaMutated = true;
          }
        }

        const boundedAuthor = item.author
          ? item.author.slice(0, MAX_AUTHOR_LENGTH)
          : '';
        const normalizeAuthorComparison = (val: string | null | undefined) =>
          isRedditFeed || isRedditCanonicalGuid
            ? (val || '').trim().replace(/^\/?(?=u\/)/i, '')
            : (val || '').trim();
        if (
          (!existing.author && boundedAuthor) ||
          (isNonRedditAuthoritativeMatch &&
            Boolean(boundedAuthor) &&
            normalizeAuthorComparison(boundedAuthor) !==
              normalizeAuthorComparison(existing.author)) ||
          (upgradedLegacyRedditGuid &&
            ((boundedAuthor &&
              normalizeAuthorComparison(boundedAuthor) !==
                normalizeAuthorComparison(existing.author)) ||
              (!boundedAuthor &&
                (existing.author === 'u/[deleted]' ||
                  existing.author === 'u/[removed]'))))
        ) {
          articleUpdates.push('author = ?');
          params.push(boundedAuthor);
          existing.author = boundedAuthor || null;
          needsUpdate = true;
          textOrMetaMutated = true;
        }

        let isCrawledBody: boolean | undefined;
        const checkIsCrawledBody = () => {
          if (isCrawledBody === undefined) {
            isCrawledBody =
              existing.body_origin === 'crawled' ||
              ((!existing.body_origin || existing.body_origin === '') &&
                Boolean(hasUpgradedCrawlJob.get(existing.id)));
          }
          return isCrawledBody;
        };

        let shouldUpgradeContent = false;
        const hasCandidateContent = rawBodies
          ? Boolean(rawBodies.rawContent)
          : Boolean(item.content);
        if (
          hasCandidateContent &&
          !(isUnverified && (existing.has_content || existing.has_summary)) &&
          (upgradedLegacyRedditGuid ||
            !(existing.saved && existing.has_content))
        ) {
          if (!existing.has_content) {
            const newLen = item.content?.length || 0;
            shouldUpgradeContent = newLen > 0;
          } else if (
            isNonRedditAuthoritativeMatch &&
            canApplyGuidBodyEdit(existing, item, rawBodies) &&
            !checkIsCrawledBody()
          ) {
            const stored = getStoredContent() || '';
            if (!rawBodies || rawBodies.rawContent !== stored) {
              const newContent = item.content || '';
              if (newContent.length > 0 && newContent !== stored) {
                const hasHtmlMarkup =
                  hasHtmlTagMarkup(stored) || hasHtmlTagMarkup(newContent);
                if (newContent.length > stored.length + 50) {
                  const existingTextLen = stripHtml(stored).length;
                  const newTextLen = stripHtml(newContent).length;
                  shouldUpgradeContent =
                    newTextLen > existingTextLen || existingTextLen === 0;
                } else if (
                  !hasHtmlMarkup &&
                  newContent.length > stored.length
                ) {
                  shouldUpgradeContent = false;
                } else {
                  shouldUpgradeContent = true;
                }
              }
            }
          } else {
            const lowerLength = Number(existing.content_length_lower || 0);
            const upperLength = Number(existing.content_length_upper || 0);
            const candidateRaw = rawBodies
              ? rawBodies.rawContent
              : item.content!;
            const tagCount = rawBodies
              ? candidateRaw.match(/<(?:a|img|source)\b/gi)?.length || 0
              : 0;
            const maxPossibleLen = rawBodies
              ? candidateRaw.length +
                tagCount * (rawBodies.contentBase.length + 50)
              : candidateRaw.length;

            if (
              maxPossibleLen > lowerLength + 50 &&
              !(
                checkIsCrawledBody() &&
                Boolean(
                  crawlSettings.cssSelector || crawlSettings.removeSelector,
                )
              )
            ) {
              const newContent = item.content || '';
              const newLen = newContent.length;
              let exceedsLengthThreshold = false;
              if (newLen > upperLength + 50) {
                exceedsLengthThreshold = true;
              } else if (newLen > lowerLength + 50) {
                const exactLength = getStoredContent()?.length || 0;
                exceedsLengthThreshold = newLen > exactLength + 50;
              }
              if (exceedsLengthThreshold) {
                const existingTextLen = stripHtml(
                  getStoredContent() || '',
                ).length;
                const newTextLen = stripHtml(newContent).length;
                shouldUpgradeContent =
                  newTextLen > existingTextLen || existingTextLen === 0;
              }
            }

            if (
              !shouldUpgradeContent &&
              upgradedLegacyRedditGuid &&
              !checkIsCrawledBody()
            ) {
              const newContent = item.content || '';
              const stored = getStoredContent() || '';
              if (newContent && newContent !== stored) {
                const existingTextLen = stripHtml(stored).length;
                const newTextLen = stripHtml(newContent).length;
                const upgradesUnformattedMarkdown =
                  newTextLen >= existingTextLen &&
                  !hasOpeningHtmlTagMarkup(stored) &&
                  hasOpeningHtmlTagMarkup(newContent);
                shouldUpgradeContent =
                  newTextLen > existingTextLen ||
                  existingTextLen === 0 ||
                  upgradesUnformattedMarkdown;
              }
            }

            if (
              !shouldUpgradeContent &&
              !checkIsCrawledBody() &&
              candidateRaw.length !== lowerLength &&
              hasArticleAnalysisText(null, candidateRaw)
            ) {
              const existingBody = getStoredContent();
              if (!hasArticleAnalysisText(null, existingBody)) {
                const newContent = item.content || '';
                shouldUpgradeContent =
                  newContent.length > 0 &&
                  newContent.length !== lowerLength &&
                  hasArticleAnalysisText(null, newContent);
              }
            }
          }
        }

        let summaryMutated = false;
        const rawSummaryCandidate = rawBodies
          ? rawBodies.rawSummary
          : undefined;
        const existingSummary = existing.summary || '';
        const isLongTagFreeSummary =
          Boolean(rawBodies) &&
          (rawSummaryCandidate || '').length > 500 &&
          !hasHtmlTagMarkup(rawSummaryCandidate || '') &&
          !hasHtmlTagMarkup(existingSummary);
        const mayNeedSummary =
          !shouldUpgradeContent &&
          !(
            existing.saved &&
            !existing.has_content &&
            existing.has_summary &&
            !upgradedLegacyRedditGuid
          ) &&
          (!existing.has_summary
            ? Boolean(rawBodies ? rawSummaryCandidate : item.summary)
            : isAuthoritativeMatch &&
              Boolean(rawBodies ? rawSummaryCandidate : item.summary) &&
              (upgradedLegacyRedditGuid ||
                !rawBodies ||
                (rawSummaryCandidate !== existingSummary &&
                  (!isLongTagFreeSummary ||
                    truncateSummary(rawSummaryCandidate || '') !==
                      existingSummary))));

        if (mayNeedSummary) {
          const sanitizedSummary = item.summary;
          const addsSummary =
            !existing.has_summary && Boolean(sanitizedSummary);
          const updatesGuidSummary =
            isAuthoritativeMatch &&
            Boolean(sanitizedSummary) &&
            sanitizedSummary !== existingSummary;
          if (addsSummary || updatesGuidSummary) {
            articleUpdates.push('summary = ?');
            params.push(sanitizedSummary);
            existing.summary = sanitizedSummary || '';
            existing.has_summary = 1;
            if (
              supportsBodyOrigin &&
              (!existing.body_origin || existing.body_origin === 'empty') &&
              sanitizedSummary
            ) {
              const healedOrigin = checkIsCrawledBody()
                ? 'crawled'
                : existing.has_content
                  ? normalizePersistedBodyOrigin(
                      undefined,
                      sanitizedSummary,
                      getStoredContent() || '',
                    )
                  : 'summary';
              articleUpdates.push('body_origin = ?');
              params.push(healedOrigin);
              existing.body_origin = healedOrigin;
            }
            needsUpdate = true;
            textOrMetaMutated = true;
            summaryMutated = true;
          }
        }

        const hasExistingCategories =
          parseJsonTextArray(existing.categories).length > 0;
        const serializedCategories =
          item.categories.length > 0 ? JSON.stringify(item.categories) : '';
        if (
          item.categories.length > 0 &&
          (!hasExistingCategories ||
            ((isNonRedditAuthoritativeMatch || upgradedLegacyRedditGuid) &&
              serializedCategories !== (existing.categories || '')))
        ) {
          articleUpdates.push('categories = ?');
          params.push(serializedCategories);
          existing.categories = serializedCategories;
          needsUpdate = true;
          textOrMetaMutated = true;
        }

        if (
          item.imageUrl &&
          (!existing.image_url ||
            (isAuthoritativeMatch &&
              !(existing.saved && existing.image_url) &&
              !checkIsCrawledBody() &&
              item.imageUrl !== existing.image_url))
        ) {
          articleUpdates.push('image_url = ?');
          params.push(item.imageUrl);
          existing.image_url = item.imageUrl;
          needsUpdate = true;
        }

        const normalizedExternalUrl = item.externalUrl
          ? normalizeArticleUrl(item.externalUrl)
          : '';
        if (
          supportsExternalUrl &&
          normalizedExternalUrl &&
          (!existing.external_url ||
            (isAuthoritativeMatch &&
              normalizedExternalUrl !== existing.external_url))
        ) {
          articleUpdates.push('external_url = ?');
          params.push(normalizedExternalUrl);
          existing.external_url = normalizedExternalUrl;
          needsUpdate = true;
        }
        const nextCrawlTargetUrl = resolveArticleCrawlTargetUrl(existing);
        if (
          prevCrawlTargetUrl &&
          nextCrawlTargetUrl &&
          prevCrawlTargetUrl !== nextCrawlTargetUrl
        ) {
          stampLegacySettledCrawlUrl(existing.id, prevCrawlTargetUrl);
        }

        const normalizedCommentsUrl = item.commentsUrl
          ? normalizeArticleUrl(item.commentsUrl)
          : '';
        if (
          supportsCommentsUrl &&
          !existing.comments_url &&
          normalizedCommentsUrl
        ) {
          articleUpdates.push('comments_url = ?');
          params.push(normalizedCommentsUrl);
          existing.comments_url = normalizedCommentsUrl;
          needsUpdate = true;
        }

        const normalizedItemLanguage = normalizeBcp47Tag(item.language);
        const currentItemLanguage = existing.language ?? null;
        if (
          supportsArticleLanguage &&
          normalizedItemLanguage !== currentItemLanguage
        ) {
          articleUpdates.push('language = ?');
          params.push(normalizedItemLanguage);
          existing.language = normalizedItemLanguage;
          needsUpdate = true;
        }

        const normalizedEnclosureUrl = safeEnclosureHttpUrl(item.enclosureUrl);
        const normalizedEnclosureType = normalizedEnclosureUrl
          ? normalizeEnclosureType(item.enclosureType)
          : null;
        const normalizedEnclosureKind = normalizedEnclosureUrl
          ? classifyEnclosureKind(
              normalizedEnclosureType,
              normalizedEnclosureUrl,
              normalizeEnclosureKind(item.enclosureKind),
            )
          : null;
        const normalizedEnclosureLength = normalizedEnclosureUrl
          ? parseEnclosureLength(item.enclosureLength)
          : null;
        const normalizedEnclosureDurationSeconds = normalizedEnclosureUrl
          ? parseEnclosureDuration(item.enclosureDurationSeconds)
          : null;
        const rawNormalizedChaptersUrl = safeEnclosureHttpUrl(
          item.enclosureChaptersUrl,
        );
        const rawNormalizedChaptersType = rawNormalizedChaptersUrl
          ? normalizeEnclosureType(item.enclosureChaptersType)
          : null;
        const normalizedEnclosureChaptersUrl =
          rawNormalizedChaptersUrl &&
          isSupportedChaptersMimeType(rawNormalizedChaptersType)
            ? rawNormalizedChaptersUrl
            : null;
        const normalizedEnclosureChaptersType = normalizedEnclosureChaptersUrl
          ? rawNormalizedChaptersType
          : null;
        const rawNormalizedTranscriptUrl = safeEnclosureHttpUrl(
          item.enclosureTranscriptUrl,
        );
        const rawNormalizedTranscriptType = rawNormalizedTranscriptUrl
          ? normalizeEnclosureType(item.enclosureTranscriptType)
          : null;
        const normalizedEnclosureTranscriptUrl =
          rawNormalizedTranscriptUrl &&
          isSupportedTranscriptMimeType(rawNormalizedTranscriptType)
            ? rawNormalizedTranscriptUrl
            : null;
        const normalizedEnclosureTranscriptType =
          normalizedEnclosureTranscriptUrl ? rawNormalizedTranscriptType : null;
        if (normalizedEnclosureUrl) {
          const shouldUpdateEnclosureUrl =
            supportsEnclosureUrl &&
            (!existing.enclosure_url ||
              (isAuthoritativeMatch &&
                normalizedEnclosureUrl !== existing.enclosure_url));
          if (shouldUpdateEnclosureUrl) {
            articleUpdates.push('enclosure_url = ?');
            params.push(normalizedEnclosureUrl);
            existing.enclosure_url = normalizedEnclosureUrl;
            needsUpdate = true;
          }
          const enclosureUrlMatches =
            shouldUpdateEnclosureUrl ||
            existing.enclosure_url === normalizedEnclosureUrl;
          if (
            supportsEnclosureType &&
            enclosureUrlMatches &&
            normalizedEnclosureType !== (existing.enclosure_type ?? null) &&
            (normalizedEnclosureType !== null || shouldUpdateEnclosureUrl)
          ) {
            articleUpdates.push('enclosure_type = ?');
            params.push(normalizedEnclosureType);
            existing.enclosure_type = normalizedEnclosureType;
            needsUpdate = true;
          }
          if (
            supportsEnclosureKind &&
            enclosureUrlMatches &&
            normalizedEnclosureKind !== (existing.enclosure_kind ?? null) &&
            (normalizedEnclosureKind !== null || shouldUpdateEnclosureUrl)
          ) {
            articleUpdates.push('enclosure_kind = ?');
            params.push(normalizedEnclosureKind);
            existing.enclosure_kind = normalizedEnclosureKind;
            needsUpdate = true;
          }
          if (
            supportsEnclosureLength &&
            enclosureUrlMatches &&
            normalizedEnclosureLength !== (existing.enclosure_length ?? null) &&
            (normalizedEnclosureLength !== null || shouldUpdateEnclosureUrl)
          ) {
            articleUpdates.push('enclosure_length = ?');
            params.push(normalizedEnclosureLength);
            existing.enclosure_length = normalizedEnclosureLength;
            needsUpdate = true;
          }
          if (
            supportsEnclosureDurationSeconds &&
            enclosureUrlMatches &&
            normalizedEnclosureDurationSeconds !==
              (existing.enclosure_duration_seconds ?? null) &&
            (normalizedEnclosureDurationSeconds !== null ||
              shouldUpdateEnclosureUrl)
          ) {
            articleUpdates.push('enclosure_duration_seconds = ?');
            params.push(normalizedEnclosureDurationSeconds);
            existing.enclosure_duration_seconds =
              normalizedEnclosureDurationSeconds;
            needsUpdate = true;
          }
          if (
            supportsEnclosureChaptersUrl &&
            enclosureUrlMatches &&
            normalizedEnclosureChaptersUrl !==
              (existing.enclosure_chapters_url ?? null) &&
            (normalizedEnclosureChaptersUrl !== null ||
              shouldUpdateEnclosureUrl ||
              isAuthoritativeMatch)
          ) {
            articleUpdates.push('enclosure_chapters_url = ?');
            params.push(normalizedEnclosureChaptersUrl);
            existing.enclosure_chapters_url = normalizedEnclosureChaptersUrl;
            needsUpdate = true;
          }
          if (
            supportsEnclosureChaptersType &&
            enclosureUrlMatches &&
            normalizedEnclosureChaptersType !==
              (existing.enclosure_chapters_type ?? null) &&
            (normalizedEnclosureChaptersType !== null ||
              shouldUpdateEnclosureUrl ||
              isAuthoritativeMatch ||
              normalizedEnclosureChaptersUrl !== null)
          ) {
            articleUpdates.push('enclosure_chapters_type = ?');
            params.push(normalizedEnclosureChaptersType);
            existing.enclosure_chapters_type = normalizedEnclosureChaptersType;
            needsUpdate = true;
          }
          if (
            supportsEnclosureTranscriptUrl &&
            enclosureUrlMatches &&
            normalizedEnclosureTranscriptUrl !==
              (existing.enclosure_transcript_url ?? null) &&
            (normalizedEnclosureTranscriptUrl !== null ||
              shouldUpdateEnclosureUrl ||
              isAuthoritativeMatch)
          ) {
            articleUpdates.push('enclosure_transcript_url = ?');
            params.push(normalizedEnclosureTranscriptUrl);
            existing.enclosure_transcript_url =
              normalizedEnclosureTranscriptUrl;
            needsUpdate = true;
          }
          if (
            supportsEnclosureTranscriptType &&
            enclosureUrlMatches &&
            normalizedEnclosureTranscriptType !==
              (existing.enclosure_transcript_type ?? null) &&
            (normalizedEnclosureTranscriptType !== null ||
              shouldUpdateEnclosureUrl ||
              isAuthoritativeMatch ||
              normalizedEnclosureTranscriptUrl !== null)
          ) {
            articleUpdates.push('enclosure_transcript_type = ?');
            params.push(normalizedEnclosureTranscriptType);
            existing.enclosure_transcript_type =
              normalizedEnclosureTranscriptType;
            needsUpdate = true;
          }
        }

        let prevContent: string | null = null;
        if (textOrMetaMutated || shouldUpgradeContent) {
          prevContent = existing.has_content ? getStoredContent() : null;
        }

        const previouslyCrawled =
          supportsArticleRevisions &&
          isAuthoritativeMatch &&
          (textOrMetaMutated || shouldUpgradeContent) &&
          checkIsCrawledBody();
        let nextContent = prevContent;
        if (shouldUpgradeContent) {
          const wasCrawledBody = checkIsCrawledBody();
          const upgradedContent = item.content;
          nextContent = upgradedContent ?? null;
          articleUpdates.push('content = ?');
          params.push(upgradedContent);
          if (supportsFeedContent) {
            articleUpdates.push('feed_content = ?');
            params.push(upgradedContent);
          }
          storedContentById.set(existing.id, upgradedContent ?? null);
          existing.has_content = upgradedContent ? 1 : 0;
          existing.content_length_lower = Array.from(
            upgradedContent || '',
          ).length;
          existing.content_length_upper = Buffer.byteLength(
            upgradedContent || '',
            'utf8',
          );
          const upgradedSummary = item.summary;
          if (upgradedSummary) {
            articleUpdates.push('summary = ?');
            params.push(upgradedSummary);
            existing.summary = upgradedSummary;
            existing.has_summary = 1;
            summaryMutated =
              summaryMutated || upgradedSummary !== (prevSummary || '');
          }
          const nextOrigin = normalizePersistedBodyOrigin(
            item.bodyOrigin,
            upgradedSummary || existing.summary || '',
            upgradedContent || '',
          );
          if (supportsBodyOrigin) {
            articleUpdates.push('body_origin = ?');
            params.push(nextOrigin);
            existing.body_origin = nextOrigin;
            isCrawledBody = nextOrigin === 'crawled';
          }
          if (supportsReadingTime) {
            articleUpdates.push('reading_time_minutes = ?');
            params.push(
              estimateReadingTimeMinutes(upgradedContent || '', nextOrigin),
            );
          }
          if (wasCrawledBody) {
            clearUpgradedCrawlJobFlag.run(existing.id);
          }
          needsUpdate = true;
          textOrMetaMutated = true;
        } else if (
          supportsBodyOrigin &&
          !existing.read &&
          !(existing.saved && (existing.has_content || existing.has_summary))
        ) {
          const alreadyUpdatedBodyOrigin =
            articleUpdates.includes('body_origin = ?');
          if (!alreadyUpdatedBodyOrigin) {
            if (checkIsCrawledBody()) {
              if (existing.body_origin !== 'crawled') {
                articleUpdates.push('body_origin = ?');
                params.push('crawled');
                existing.body_origin = 'crawled';
                needsUpdate = true;
              }
            } else if (
              !isArticleBodyOrigin(existing.body_origin) ||
              existing.body_origin !== (item.bodyOrigin ?? '')
            ) {
              const storedContent = existing.has_content
                ? getStoredContent() || ''
                : '';
              const storedSummary = existing.summary || '';
              const candidateRawContent = rawBodies
                ? rawBodies.rawContent
                : item.content || '';
              const matchesPolledFeedBody =
                !existing.has_content ||
                (rawBodies ? rawBodies.rawContent === storedContent : false) ||
                (item.content || '') === storedContent ||
                (candidateRawContent.length > 0 &&
                  stripHtml(storedContent) === stripHtml(candidateRawContent));
              const healedOrigin = normalizePersistedBodyOrigin(
                matchesPolledFeedBody ? item.bodyOrigin : undefined,
                storedSummary,
                storedContent,
              );
              if (healedOrigin !== existing.body_origin) {
                articleUpdates.push('body_origin = ?');
                params.push(healedOrigin);
                existing.body_origin = healedOrigin;
                if (supportsReadingTime) {
                  articleUpdates.push('reading_time_minutes = ?');
                  params.push(
                    estimateReadingTimeMinutes(storedContent, healedOrigin),
                  );
                }
                needsUpdate = true;
                if (
                  healedOrigin === 'full' &&
                  !shouldCrawlArticleBody(
                    'full',
                    crawlSettings.cssSelector,
                    feedRemoveSelector,
                  )
                ) {
                  cancelNonForcedQueuedArticleCrawl.run(existing.id);
                  if (!archiveMode) {
                    healedToFullArticleIds.add(existing.id);
                  }
                }
              }
            }
          }
        }

        const titleUpdated = existing.title !== prevTitle;
        if (
          supportsArticleRevisions &&
          isAuthoritativeMatch &&
          (titleUpdated || shouldUpgradeContent || summaryMutated)
        ) {
          // Compare snapshots of the Feed tab, never a publisher crawl against RSS.
          let previousFeedBody = prevContent;
          if (previouslyCrawled) {
            const snapshot = supportsFeedContent
              ? (db
                  .prepare('SELECT feed_content FROM articles WHERE id = ?')
                  .pluck()
                  .get(existing.id) as string | null | undefined)
              : null;
            previousFeedBody = snapshot?.trim() ? snapshot : null;
          }
          const shouldCaptureRevision = shouldRecordArticleRevision(
            {
              title: prevTitle,
              summary: prevSummary,
              content: previousFeedBody,
            },
            {
              title: existing.title,
              summary: existing.summary,
              content: shouldUpgradeContent ? nextContent : previousFeedBody,
            },
          );
          const statements = shouldCaptureRevision
            ? getRevisionStatements()
            : null;
          if (statements) {
            statements.insert(
              crypto.randomUUID(),
              existing.id,
              prevTitle ?? '',
              prevSummary ?? '',
              previousFeedBody ?? '',
              batchFetchedAt,
            );
            statements.prune(existing.id, MAX_ARTICLE_REVISIONS_PER_ARTICLE);
            const nextRevisionCount = (existing.revision_count || 0) + 1;
            articleUpdates.push('content_updated_at = ?', 'revision_count = ?');
            params.push(batchFetchedAt, nextRevisionCount);
            existing.revision_count = nextRevisionCount;
            needsUpdate = true;
          }
        }

        if (needsUpdate) {
          params.push(existing.id);
          db.prepare(
            `UPDATE articles SET ${articleUpdates.join(', ')}, updated_at = ? WHERE id = ?`,
          ).run(...params.slice(0, -1), batchFetchedAt, params.at(-1));
        }

        let existingVisible =
          !existing.hidden && !existing.rejected && !existing.thumbs_down;

        const resolveExistingShouldCrawl = (): boolean => {
          if (
            !queueFullTextCrawl ||
            !existingVisible ||
            existing.read ||
            !(existing.external_url || existing.url).trim()
          ) {
            return false;
          }
          let origin = isArticleBodyOrigin(existing.body_origin)
            ? existing.body_origin
            : undefined;
          if (!origin) {
            origin = checkIsCrawledBody()
              ? 'crawled'
              : resolveArticleBodyOrigin({
                  bodyOrigin: shouldUpgradeContent
                    ? item.bodyOrigin
                    : undefined,
                  summary: existing.summary,
                  content: getStoredContent(),
                });
          }
          if (
            existing.saved &&
            existing.has_content &&
            hasStoredFullArticleBody({
              content: getStoredContent(),
              resolvedOrigin: origin,
            })
          ) {
            return false;
          }
          return shouldCrawlArticleBody(
            origin,
            crawlSettings.cssSelector,
            crawlSettings.removeSelector,
          );
        };

        if (!textOrMetaMutated) {
          if (resolveExistingShouldCrawl()) {
            crawlCandidateIds.push(existing.id);
          }
          return;
        }

        const prevSummaryPlain = stripHtml(prevSummary || '');
        const nextSummaryPlain = stripHtml(existing.summary || '');
        const prevContentPlain = stripHtml(prevContent || '');
        const nextContentPlain = stripHtml(nextContent || '');
        const hasFullBody =
          existing.body_origin === 'full' ||
          existing.body_origin === 'crawled' ||
          (Boolean(prevContentPlain) &&
            (prevContentPlain !== prevSummaryPlain ||
              (!shouldUpgradeContent &&
                (nextSummaryPlain.includes('Top comments:') ||
                  nextSummaryPlain.startsWith(prevContentPlain)))));
        const ignoreSummaryChurn =
          summaryMutated &&
          hasFullBody &&
          (!shouldUpgradeContent || nextContentPlain !== nextSummaryPlain);
        const onlyIgnoredSummaryChurn =
          ignoreSummaryChurn &&
          !shouldUpgradeContent &&
          prevTitle === existing.title &&
          prevAuthor === existing.author &&
          prevCategories === existing.categories;

        const existingShouldCrawl = resolveExistingShouldCrawl();

        if (
          !onlyIgnoredSummaryChurn &&
          existingVisible &&
          !existing.read &&
          !existing.saved
        ) {
          if (existingShouldCrawl) {
            preferencesMod.applyPreferenceModelToArticle(existing.id, {
              ...(options.now !== undefined ? { db, now: batchFetchedAt } : {}),
              ignoreBodyContent: true,
            });
          } else if (options.now !== undefined) {
            preferencesMod.applyPreferenceModelToArticle(existing.id, {
              db,
              now: batchFetchedAt,
            });
          } else {
            preferencesMod.applyPreferenceModelToArticle(existing.id);
          }
          const refreshedVisibility = db
            .prepare(
              'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
            )
            .get(existing.id) as
            | { hidden: number; rejected: number; thumbs_down: number }
            | undefined;
          existingVisible =
            Boolean(refreshedVisibility) &&
            !refreshedVisibility?.hidden &&
            !refreshedVisibility?.rejected &&
            !refreshedVisibility?.thumbs_down;
          existing.hidden = refreshedVisibility?.hidden ? 1 : 0;
          existing.rejected = refreshedVisibility?.rejected ? 1 : 0;
          existing.thumbs_down = refreshedVisibility?.thumbs_down ? 1 : 0;
          if (!existingVisible) {
            cancelQueuedArticleWork.run(existing.id);
          }
        }

        if (existingVisible && existingShouldCrawl) {
          crawlCandidateIds.push(existing.id);
          if (!onlyIgnoredSummaryChurn && !existing.read && !existing.saved) {
            deferredBodyPrefIds.add(existing.id);
          }
        }

        if (existingVisible && existingShouldCrawl) {
          preferencesMod.updateHeuristicScore(existing.id, {
            ignoreBodyContent: true,
          });
        } else {
          preferencesMod.updateHeuristicScore(existing.id);
        }
        refreshCombinedScore(existing.id);

        if (existing.read && !existing.saved) {
          if (
            ignoreSummaryChurn &&
            hasTrackedPromptSnapshot(db, existing.id) &&
            (onlyIgnoredSummaryChurn ||
              areArticlePromptInputsEquivalent(
                {
                  title: prevTitle,
                  author: prevAuthor,
                  categories: prevCategories,
                  summary: prevSummary,
                  content: prevContent,
                },
                {
                  title: existing.title,
                  author: existing.author,
                  categories: existing.categories,
                  summary: prevSummary,
                  content: nextContent,
                },
              ))
          ) {
            refreshTrackedPromptSnapshotForIgnoredChurn(
              db,
              existing.id,
              {
                title: existing.title,
                author: existing.author,
                categories: existing.categories,
                summary: existing.summary,
                content: nextContent,
              },
              batchFetchedAt,
              needsUpdate ? batchFetchedAt : undefined,
            );
          }
          return;
        }

        const effectiveAfterSummary = ignoreSummaryChurn
          ? prevSummary
          : existing.summary;

        const aiPromptChanged = !areArticlePromptInputsEquivalent(
          {
            title: prevTitle,
            author: prevAuthor,
            categories: prevCategories,
            summary: prevSummary,
            content: prevContent,
          },
          {
            title: existing.title,
            author: existing.author,
            categories: existing.categories,
            summary: effectiveAfterSummary,
            content: nextContent,
          },
        );

        if (aiPromptChanged) {
          aiPromptMutated = true;
          if (hasArticleAnalysisText(existing.summary, nextContent)) {
            db.prepare(
              `UPDATE article_ai_metadata
             SET analysis_error = '', processed_at = NULL
             WHERE article_id = ? AND analysis_status = 'ready'`,
            ).run(existing.id);
          }
          if (shouldUpgradeContent) {
            db.prepare(
              `DELETE FROM jobs
             WHERE type = 'ai_process' AND status IN ('completed', 'failed')
               AND CASE WHEN json_valid(payload) = 1
                        THEN json_extract(payload, '$.articleId') END = ?`,
            ).run(existing.id);
          }
        }

        const existingAiMeta = readExistingAiMeta.get(existing.id) as
          | {
              id: string;
              created_at: number;
              analysis_status: string | null;
            }
          | undefined;
        const willQueueAi = queueAi && aiPromptChanged;
        if (
          ignoreSummaryChurn &&
          existingAiMeta?.analysis_status === 'ready' &&
          existingAiMeta.id &&
          existingAiMeta.created_at != null &&
          !aiPromptChanged
        ) {
          refreshTrackedPromptSnapshotForEquivalentChurn(
            db,
            existing.id,
            {
              metadataId: existingAiMeta.id,
              createdAt: existingAiMeta.created_at,
              promptInput: {
                title: existing.title,
                author: existing.author,
                categories: existing.categories,
                summary: existing.summary,
                content: nextContent,
              },
              ...(needsUpdate ? { articleUpdatedAt: batchFetchedAt } : {}),
            },
            batchFetchedAt,
          );
        } else if (ignoreSummaryChurn && !aiPromptChanged) {
          refreshTrackedPromptSnapshotForIgnoredChurn(
            db,
            existing.id,
            {
              title: existing.title,
              author: existing.author,
              categories: existing.categories,
              summary: existing.summary,
              content: nextContent,
            },
            batchFetchedAt,
            needsUpdate ? batchFetchedAt : undefined,
          );
        }

        const canQueueExistingAi =
          (existingVisible || Boolean(existing.saved)) &&
          !existing.rejected &&
          !existing.thumbs_down;
        const shouldQueueAi =
          willQueueAi &&
          canQueueExistingAi &&
          (Boolean(existing.has_content) ||
            Boolean(existing.has_summary) ||
            hasArticleAnalysisText(
              rawBodies ? rawBodies.rawSummary : item.summary,
              rawBodies ? rawBodies.rawContent : item.content,
            ));
        if (shouldQueueAi) {
          db.prepare(
            `UPDATE article_ai_metadata
           SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
           WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
          ).run(existing.id);
          aiCandidateIds.push(existing.id);
        }
      };

      const detectRepublished =
        dedupStrategy === 'default' &&
        !archiveMode &&
        !isRedditFeed &&
        !currentFeedUrl.startsWith(WEBHOOK_FEED_URL_PREFIX);
      const readRecentlyPublished = db.prepare(
        `SELECT id FROM articles
         WHERE feed_id = ? AND published_at BETWEEN ? AND ?
         ORDER BY published_at DESC, id DESC`,
      );
      // Some publishers replace a story with a copy at a new URL and GUID. Treat it as the same
      // article when the title and summary are unchanged and the old URL has left the feed.
      const findRepublished = (
        { item }: PreparedItem,
        publishedAt: number | null,
      ): ExistingArticle | undefined => {
        if (
          !detectRepublished ||
          publishedAt === null ||
          !item.summary ||
          isPlaceholderTitle(item.title)
        ) {
          return undefined;
        }
        const recent = readRecentlyPublished
          .pluck()
          .all(
            feedId,
            publishedAt - REPUBLISH_WINDOW_MS,
            publishedAt,
          ) as string[];
        return recent
          .map((id) => existingById.get(id))
          .find(
            (candidate) =>
              candidate !== undefined &&
              titlesMatch(candidate.title, item.title) &&
              candidate.summary === item.summary &&
              (candidate.enclosure_url ?? null) ===
                safeEnclosureHttpUrl(item.enclosureUrl) &&
              !urlsInFetch.has(normalizeArticleUrl(candidate.url)),
          );
      };
      const adoptRepublishedIdentity = (
        existing: ExistingArticle,
        { normalizedUrl, guid }: PreparedItem,
        publishedAt: number | null,
      ) => {
        const prevCrawlTargetUrl = resolveArticleCrawlTargetUrl(existing);
        db.prepare(
          'UPDATE articles SET url = ?, guid = ?, published_at = ?, updated_at = ? WHERE id = ?',
        ).run(normalizedUrl, guid, publishedAt, batchFetchedAt, existing.id);
        const previousGuid = normalizeGuid(existing.guid || undefined);
        if (existingByGuid.get(previousGuid) === existing) {
          existingByGuid.delete(previousGuid);
        }
        removeFromUrlIndex(normalizeArticleUrl(existing.url), existing);
        existing.url = normalizedUrl;
        existing.guid = guid;
        addToUrlIndex(normalizedUrl, existing);
        if (guid) existingByGuid.set(guid, existing);
        const nextCrawlTargetUrl = resolveArticleCrawlTargetUrl(existing);
        if (
          prevCrawlTargetUrl &&
          nextCrawlTargetUrl &&
          prevCrawlTargetUrl !== nextCrawlTargetUrl
        ) {
          stampLegacySettledCrawlUrl(existing.id, prevCrawlTargetUrl);
        }
      };

      const deferredItems: PreparedItem[] = [];
      for (const prepared of preparedItems) {
        if (dedupStrategy !== 'default' || !prepared.guid) {
          deferredItems.push(prepared);
          continue;
        }
        const guidMatch =
          findGuidMatch(prepared.guid) || findExistingByIdForGuidItem(prepared);
        if (guidMatch) {
          if (!ignoreEntryUpdates) {
            reconcileExisting(guidMatch, prepared);
          }
        } else {
          deferredItems.push(prepared);
        }
      }

      const articleColumns = [
        'id',
        'feed_id',
        'guid',
        'url',
        'title',
        'author',
        'summary',
        'content',
        ...(supportsFeedContent ? ['feed_content'] : []),
        ...(supportsBodyOrigin ? ['body_origin'] : []),
        ...(supportsReadingTime ? ['reading_time_minutes'] : []),
        'image_url',
        ...(supportsEnclosureUrl ? ['enclosure_url'] : []),
        ...(supportsEnclosureType ? ['enclosure_type'] : []),
        ...(supportsEnclosureKind ? ['enclosure_kind'] : []),
        ...(supportsEnclosureLength ? ['enclosure_length'] : []),
        ...(supportsEnclosureDurationSeconds
          ? ['enclosure_duration_seconds']
          : []),
        ...(supportsEnclosureChaptersUrl ? ['enclosure_chapters_url'] : []),
        ...(supportsEnclosureChaptersType ? ['enclosure_chapters_type'] : []),
        ...(supportsEnclosureTranscriptUrl ? ['enclosure_transcript_url'] : []),
        ...(supportsEnclosureTranscriptType
          ? ['enclosure_transcript_type']
          : []),
        ...(supportsExternalUrl ? ['external_url'] : []),
        ...(supportsCommentsUrl ? ['comments_url'] : []),
        ...(supportsArticleLanguage ? ['language'] : []),
        'categories',
        'published_at',
        'fetched_at',
        'created_at',
        'updated_at',
      ];
      const rowPlaceholder = `(${articleColumns.map(() => '?').join(', ')})`;
      const pendingInsertRows: Array<Array<string | number | null>> = [];
      const newlyInsertedMeta: Array<{
        articleId: string;
        title: string;
        author: string;
        summary: string;
        url: string;
        categories: string[];
        hasAnalysisText: boolean;
        shouldCrawl: boolean;
      }> = [];

      const flushPendingInserts = () => {
        if (!pendingInsertRows.length) return;
        const valuesSql = pendingInsertRows
          .map(() => rowPlaceholder)
          .join(', ');
        const flatParams: Array<string | number | null> = [];
        for (const rowValues of pendingInsertRows) {
          flatParams.push(...rowValues);
        }
        db.prepare(
          `INSERT INTO articles (${articleColumns.join(', ')}) VALUES ${valuesSql}`,
        ).run(...flatParams);
        pendingInsertRows.length = 0;
      };

      for (const prepared of deferredItems) {
        const { item, itemIndex, normalizedUrl, guid, articleId } = prepared;
        const existing = findStrategyMatch(prepared, 'deferred');
        if (existing) {
          if (!ignoreEntryUpdates) {
            flushPendingInserts();
            reconcileExisting(existing, prepared);
          }
          continue;
        }

        const fetchedAt = batchFetchedAt - itemIndex;
        const publishedAt = item.publishedAt?.getTime();
        const storedPublishedAt =
          publishedAt != null &&
          Number.isFinite(publishedAt) &&
          publishedAt <= batchFetchedAt
            ? publishedAt
            : null;

        const republished = findRepublished(prepared, storedPublishedAt);
        if (republished) {
          if (!ignoreEntryUpdates) {
            flushPendingInserts();
            adoptRepublishedIdentity(republished, prepared, storedPublishedAt);
            reconcileExisting(republished, prepared);
          }
          continue;
        }

        const sanitizedSummary = item.summary || '';
        const sanitizedContent = item.content || '';
        const bodyOrigin = normalizePersistedBodyOrigin(
          item.bodyOrigin,
          sanitizedSummary,
          sanitizedContent,
        );
        const readingTimeMinutes = supportsReadingTime
          ? estimateReadingTimeMinutes(sanitizedContent, bodyOrigin)
          : null;
        const boundedAuthor = item.author
          ? item.author.slice(0, MAX_AUTHOR_LENGTH)
          : '';
        const normalizedArticleLanguage = normalizeBcp47Tag(item.language);
        const normalizedEnclosureUrl = safeEnclosureHttpUrl(item.enclosureUrl);
        const normalizedEnclosureType = normalizedEnclosureUrl
          ? normalizeEnclosureType(item.enclosureType)
          : null;
        const normalizedEnclosureKind = normalizedEnclosureUrl
          ? classifyEnclosureKind(
              normalizedEnclosureType,
              normalizedEnclosureUrl,
              normalizeEnclosureKind(item.enclosureKind),
            )
          : null;
        const normalizedEnclosureLength = normalizedEnclosureUrl
          ? parseEnclosureLength(item.enclosureLength)
          : null;
        const normalizedEnclosureDurationSeconds = normalizedEnclosureUrl
          ? parseEnclosureDuration(item.enclosureDurationSeconds)
          : null;
        const rawNormalizedChaptersUrl = normalizedEnclosureUrl
          ? safeEnclosureHttpUrl(item.enclosureChaptersUrl)
          : null;
        const rawNormalizedChaptersType = rawNormalizedChaptersUrl
          ? normalizeEnclosureType(item.enclosureChaptersType)
          : null;
        const normalizedEnclosureChaptersUrl =
          rawNormalizedChaptersUrl &&
          isSupportedChaptersMimeType(rawNormalizedChaptersType)
            ? rawNormalizedChaptersUrl
            : null;
        const normalizedEnclosureChaptersType = normalizedEnclosureChaptersUrl
          ? rawNormalizedChaptersType
          : null;
        const rawNormalizedTranscriptUrl = normalizedEnclosureUrl
          ? safeEnclosureHttpUrl(item.enclosureTranscriptUrl)
          : null;
        const rawNormalizedTranscriptType = rawNormalizedTranscriptUrl
          ? normalizeEnclosureType(item.enclosureTranscriptType)
          : null;
        const normalizedEnclosureTranscriptUrl =
          rawNormalizedTranscriptUrl &&
          isSupportedTranscriptMimeType(rawNormalizedTranscriptType)
            ? rawNormalizedTranscriptUrl
            : null;
        const normalizedEnclosureTranscriptType =
          normalizedEnclosureTranscriptUrl ? rawNormalizedTranscriptType : null;
        const normalizedExternalUrl = item.externalUrl
          ? normalizeArticleUrl(item.externalUrl)
          : '';
        const normalizedCommentsUrl = item.commentsUrl
          ? normalizeArticleUrl(item.commentsUrl)
          : '';

        pendingInsertRows.push([
          articleId,
          feedId,
          guid,
          normalizedUrl,
          item.title,
          boundedAuthor,
          sanitizedSummary,
          sanitizedContent,
          ...(supportsFeedContent ? [sanitizedContent] : []),
          ...(supportsBodyOrigin ? [bodyOrigin] : []),
          ...(supportsReadingTime ? [readingTimeMinutes] : []),
          item.imageUrl || '',
          ...(supportsEnclosureUrl ? [normalizedEnclosureUrl] : []),
          ...(supportsEnclosureType ? [normalizedEnclosureType] : []),
          ...(supportsEnclosureKind ? [normalizedEnclosureKind] : []),
          ...(supportsEnclosureLength ? [normalizedEnclosureLength] : []),
          ...(supportsEnclosureDurationSeconds
            ? [normalizedEnclosureDurationSeconds]
            : []),
          ...(supportsEnclosureChaptersUrl
            ? [normalizedEnclosureChaptersUrl]
            : []),
          ...(supportsEnclosureChaptersType
            ? [normalizedEnclosureChaptersType]
            : []),
          ...(supportsEnclosureTranscriptUrl
            ? [normalizedEnclosureTranscriptUrl]
            : []),
          ...(supportsEnclosureTranscriptType
            ? [normalizedEnclosureTranscriptType]
            : []),
          ...(supportsExternalUrl ? [normalizedExternalUrl] : []),
          ...(supportsCommentsUrl ? [normalizedCommentsUrl] : []),
          ...(supportsArticleLanguage ? [normalizedArticleLanguage] : []),
          JSON.stringify(item.categories),
          storedPublishedAt,
          fetchedAt,
          batchFetchedAt,
          batchFetchedAt,
        ]);
        if (pendingInsertRows.length >= ARTICLE_INSERT_CHUNK_SIZE) {
          flushPendingInserts();
        }

        newArticleIds.push(articleId);
        newlyInsertedMeta.push({
          articleId,
          title: item.title,
          author: boundedAuthor,
          summary: sanitizedSummary,
          url: normalizedUrl,
          categories: item.categories,
          hasAnalysisText:
            queueAi &&
            hasArticleAnalysisText(sanitizedSummary, sanitizedContent),
          shouldCrawl:
            queueFullTextCrawl &&
            Boolean((normalizedExternalUrl || normalizedUrl).trim()) &&
            shouldCrawlArticleBody(
              bodyOrigin,
              crawlSettings.cssSelector,
              feedRemoveSelector,
            ),
        });
        storedContentById.set(articleId, sanitizedContent);

        const inserted: ExistingArticle = {
          id: articleId,
          url: normalizedUrl,
          guid: guid || null,
          title: item.title,
          summary: sanitizedSummary || null,
          image_url: item.imageUrl || null,
          content_length_lower: sanitizedContent.length,
          content_length_upper: sanitizedContent.length,
          has_content: sanitizedContent ? 1 : 0,
          has_summary: sanitizedSummary ? 1 : 0,
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbs_down: 0,
          author: boundedAuthor || null,
          categories: item.categories.length
            ? JSON.stringify(item.categories)
            : '[]',
          external_url: normalizedExternalUrl || null,
          body_origin: bodyOrigin,
          comments_url: normalizedCommentsUrl || null,
          language: normalizedArticleLanguage,
          enclosure_url: normalizedEnclosureUrl,
          enclosure_type: normalizedEnclosureType,
          enclosure_kind: normalizedEnclosureKind,
          enclosure_length: normalizedEnclosureLength,
          enclosure_duration_seconds: normalizedEnclosureDurationSeconds,
          enclosure_chapters_url: normalizedEnclosureChaptersUrl,
          enclosure_chapters_type: normalizedEnclosureChaptersType,
          enclosure_transcript_url: normalizedEnclosureTranscriptUrl,
          enclosure_transcript_type: normalizedEnclosureTranscriptType,
          revision_count: 0,
        };
        existingById.set(articleId, inserted);
        addToUrlIndex(normalizedUrl, inserted);
        if (dedupStrategy === 'title') {
          addToTitleIndex(item.title, inserted);
        }
        if (guid) {
          existingByGuid.set(guid, inserted);
          const canonicalSuffix = getRedditCanonicalIdSuffix(guid);
          if (canonicalSuffix) {
            existingCanonicalRedditSuffixes.add(canonicalSuffix);
          }
          const legacySuffix = getRedditLegacyIdSuffix(guid);
          if (legacySuffix && !existingByRedditLegacySuffix.has(legacySuffix)) {
            existingByRedditLegacySuffix.set(legacySuffix, inserted);
          }
        }
        articlesNew++;
      }

      flushPendingInserts();

      if (newArticleIds.length > 0) {
        let filterAutoSavedIds = new Set<string>();
        let filterMarkedReadIds = new Set<string>();
        const filterHiddenIds = applyFeedFilterRulesToArticles(
          db,
          feedId,
          newlyInsertedMeta.map((meta) => ({
            id: meta.articleId,
            title: meta.title,
            author: meta.author,
            summary: meta.summary,
            url: meta.url,
            categories: meta.categories,
          })),
          {
            now: batchFetchedAt,
            onActions: ({ autoSavedIds, markedReadIds }) => {
              filterAutoSavedIds = autoSavedIds;
              filterMarkedReadIds = markedReadIds;
            },
          },
        );
        for (const savedId of filterAutoSavedIds) {
          const existingEntry = existingById.get(savedId);
          if (existingEntry) {
            existingEntry.saved = 1;
          }
        }
        for (const readId of filterMarkedReadIds) {
          const existingEntry = existingById.get(readId);
          if (existingEntry) {
            existingEntry.read = 1;
          }
        }

        const filterSuppressedReadIds = new Set<string>();
        for (const readId of filterMarkedReadIds) {
          if (!filterAutoSavedIds.has(readId)) {
            filterSuppressedReadIds.add(readId);
          }
        }

        const remainingNewArticleIds =
          filterHiddenIds.size > 0
            ? newArticleIds.filter((id) => !filterHiddenIds.has(id))
            : newArticleIds;

        const newIgnoreBodyIds = new Set<string>();
        for (const meta of newlyInsertedMeta) {
          if (
            meta.shouldCrawl &&
            !filterHiddenIds.has(meta.articleId) &&
            !filterSuppressedReadIds.has(meta.articleId)
          ) {
            newIgnoreBodyIds.add(meta.articleId);
          }
        }

        const batchHiddenIds =
          remainingNewArticleIds.length === 0
            ? new Set<string>()
            : withScoreHistorySuppressed((): Set<string> | null => {
                if (
                  'applyPreferenceModelToArticles' in preferencesMod &&
                  typeof preferencesMod.applyPreferenceModelToArticles ===
                    'function'
                ) {
                  const result = preferencesMod.applyPreferenceModelToArticles(
                    remainingNewArticleIds,
                    {
                      db,
                      now: batchFetchedAt,
                      ...(newIgnoreBodyIds.size > 0
                        ? { ignoreBodyContentIds: newIgnoreBodyIds }
                        : {}),
                    },
                  );
                  if (result instanceof Set) {
                    return result;
                  }
                  return null;
                }
                for (const articleId of remainingNewArticleIds) {
                  if (newIgnoreBodyIds.has(articleId)) {
                    preferencesMod.applyPreferenceModelToArticle(articleId, {
                      ...(options.now !== undefined
                        ? { db, now: batchFetchedAt }
                        : {}),
                      ignoreBodyContent: true,
                    });
                  } else if (options.now !== undefined) {
                    preferencesMod.applyPreferenceModelToArticle(articleId, {
                      db,
                      now: batchFetchedAt,
                    });
                  } else {
                    preferencesMod.applyPreferenceModelToArticle(articleId);
                  }
                }
                return null;
              });

        const visibilityById = new Map<
          string,
          { hidden: number; rejected: number; thumbs_down: number }
        >();
        if (batchHiddenIds === null && remainingNewArticleIds.length > 0) {
          for (
            let offset = 0;
            offset < remainingNewArticleIds.length;
            offset += ARTICLE_SELECT_CHUNK_SIZE
          ) {
            const chunk = remainingNewArticleIds.slice(
              offset,
              offset + ARTICLE_SELECT_CHUNK_SIZE,
            );
            const rows = db
              .prepare(
                `SELECT id, hidden, rejected, thumbs_down
               FROM articles
               WHERE id IN (${chunk.map(() => '?').join(', ')})`,
              )
              .all(...chunk) as Array<{
              id: string;
              hidden: number;
              rejected: number;
              thumbs_down: number;
            }>;
            for (const row of rows) {
              visibilityById.set(row.id, row);
            }
          }
        }

        const visibleNewArticleIds: string[] = [];
        for (const {
          articleId,
          hasAnalysisText,
          shouldCrawl,
        } of newlyInsertedMeta) {
          const isVisible = filterHiddenIds.has(articleId)
            ? false
            : batchHiddenIds !== null
              ? !batchHiddenIds.has(articleId)
              : (() => {
                  const visibility = visibilityById.get(articleId);
                  return (
                    Boolean(visibility) &&
                    !visibility?.hidden &&
                    !visibility?.rejected &&
                    !visibility?.thumbs_down
                  );
                })();
          const existingEntry = existingById.get(articleId);
          if (existingEntry && !isVisible) {
            existingEntry.hidden = 1;
          }
          if (isVisible) {
            visibleNewArticleIds.push(articleId);
            if (!archiveMode && !filterSuppressedReadIds.has(articleId)) {
              if (shouldCrawl) {
                crawlCandidateIds.push(articleId);
                deferredBodyPrefIds.add(articleId);
              }
              if (queueAi && hasAnalysisText) {
                aiCandidateIds.push(articleId);
              }
            }
          }
        }

        if (
          !archiveMode &&
          visibleNewArticleIds.length > 0 &&
          hasEnabledWebhookForEvent('article.ingested')
        ) {
          const payloadsById = buildArticleWebhookPayloadsBatch(
            visibleNewArticleIds,
            db,
          );
          for (const articleId of visibleNewArticleIds) {
            const payload = payloadsById.get(articleId);
            if (payload) {
              webhookDispatches.push({ articleId, payload });
            }
          }
        }
      }

      if (!archiveMode && crawlCandidateIds.length > 0) {
        enqueueArticleCrawlBatch(crawlCandidateIds, {
          feedId,
          now: batchFetchedAt,
          db,
          queuedIds: crawlQueuedArticleIds,
          activeOrQueuedIds: crawlPendingArticleIds,
        });
      }

      const settledDeferredIds =
        deferredBodyPrefIds.size > 0
          ? [...deferredBodyPrefIds].filter(
              (id) => !crawlPendingArticleIds.has(id),
            )
          : [];
      const postDeferredHiddenIds = new Set<string>();
      if (settledDeferredIds.length > 0) {
        if (
          'applyPreferenceModelToArticles' in preferencesMod &&
          typeof preferencesMod.applyPreferenceModelToArticles === 'function'
        ) {
          const hidden = preferencesMod.applyPreferenceModelToArticles(
            settledDeferredIds,
            { db, now: batchFetchedAt },
          );
          if (hidden instanceof Set) {
            for (const id of hidden) {
              postDeferredHiddenIds.add(id);
            }
          }
        } else {
          for (const id of settledDeferredIds) {
            if (options.now !== undefined) {
              preferencesMod.applyPreferenceModelToArticle(id, {
                db,
                now: batchFetchedAt,
              });
            } else {
              preferencesMod.applyPreferenceModelToArticle(id);
            }
            const vis = db
              .prepare(
                'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
              )
              .get(id) as
              | { hidden: number; rejected: number; thumbs_down: number }
              | undefined;
            if (!vis || vis.hidden || vis.rejected || vis.thumbs_down) {
              postDeferredHiddenIds.add(id);
            }
          }
        }
        for (const hiddenId of postDeferredHiddenIds) {
          cancelQueuedArticleWork.run(hiddenId);
          const existingEntry = existingById.get(hiddenId);
          if (existingEntry) {
            existingEntry.hidden = 1;
          }
        }
      }

      // Cap only after every visibility pass, so an item hidden above cannot
      // push an older unread item out.
      const capExpiredIds = new Set<string>();
      if (newArticleIds.length > 0) {
        try {
          const capResult = enforceFeedUnreadCap(feedId, batchFetchedAt, db);
          for (const expiredId of capResult.affectedArticleIds) {
            capExpiredIds.add(expiredId);
          }
        } catch (error) {
          recordAppError({
            source: 'feed.ingester.unread_cap',
            error,
            details: { feedId },
          });
        }
      }
      // Drop every job just queued for a new item that did not stay unread,
      // including the automatic `force` crawls that expiry otherwise preserves.
      for (const articleId of newArticleIds) {
        if (capExpiredIds.has(articleId)) {
          cancelQueuedArticleWork.run(articleId);
          crawlQueuedArticleIds.delete(articleId);
        }
      }
      for (let i = webhookDispatches.length - 1; i >= 0; i -= 1) {
        // Capped items stay visible, so they still announce their ingestion.
        if (postDeferredHiddenIds.has(webhookDispatches[i].articleId)) {
          webhookDispatches.splice(i, 1);
        }
      }

      const eligibleAiIds = aiCandidateIds.filter(
        (id) =>
          !capExpiredIds.has(id) &&
          !crawlPendingArticleIds.has(id) &&
          !postDeferredHiddenIds.has(id),
      );
      if (!archiveMode && eligibleAiIds.length > 0) {
        aiJobsQueued += enqueueAiProcessBatch(eligibleAiIds, {
          feedId,
          now: batchFetchedAt,
          db,
        });
        for (const id of eligibleAiIds) {
          aiQueuedArticleIds.add(id);
        }
      }

      const completedAt = resolveNow(options.now);
      commitTimestamp = completedAt;
      if (!archiveMode) {
        const fetchCompletedAt = options.logId
          ? completedAt
          : (options.startedAt ?? completedAt);
        const updated = db
          .prepare(
            "UPDATE feed_fetch_logs SET status = ?, articles_found = ?, articles_new = ?, completed_at = ? WHERE id = ? AND status IN ('pending', 'fetching')",
          )
          .run(
            'success',
            fetchResult.items.length,
            articlesNew,
            completedAt,
            logId,
          );
        if (updated.changes === 0) {
          return {
            canceled: true as const,
            disabled: false,
            articlesNew: 0,
          };
        }

        const feedUpdates: string[] = [
          "last_fetch_status = 'success'",
          'last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?)',
          'error_count = 0',
          "last_error = ''",
        ];
        const feedValues: (string | number | null)[] = [fetchCompletedAt];
        if (articlesNew > 0) {
          feedUpdates.push(
            'last_changed_at = ?',
            'fetch_count_since_change = 0',
          );
          feedValues.push(completedAt);
        } else {
          feedUpdates.push('fetch_count_since_change = ?');
          feedValues.push((options.fetchCountSinceChange || 0) + 1);
        }
        const backfillExhausted =
          supportsSourceMetadata &&
          isBackfillExhaustedInMetadata(currentFeedSourceMetadata);
        if (supportsSourceMetadata) {
          let nextSourceMetadata = currentFeedSourceMetadata ?? '{}';
          let sourceMetadataChanged = false;
          if (
            extractPendingRedirectUrlFromMetadata(nextSourceMetadata) !== null
          ) {
            nextSourceMetadata =
              clearPendingRedirectMetadata(nextSourceMetadata);
            sourceMetadataChanged = true;
          }
          if (options.migratedRedirect && backfillExhausted) {
            nextSourceMetadata =
              clearBackfillExhaustedMetadata(nextSourceMetadata);
            sourceMetadataChanged = true;
          }
          if (options.faviconRetryAt === null) {
            if (
              extractFaviconRetryAtFromMetadata(nextSourceMetadata) !== null
            ) {
              nextSourceMetadata =
                clearFaviconRetryMetadata(nextSourceMetadata);
              sourceMetadataChanged = true;
            }
          } else if (typeof options.faviconRetryAt === 'number') {
            nextSourceMetadata = writeFaviconRetryMetadata(
              nextSourceMetadata,
              options.faviconRetryAt,
            );
            sourceMetadataChanged = true;
          }
          if (sourceMetadataChanged) {
            feedUpdates.push('source_metadata = ?');
            feedValues.push(nextSourceMetadata);
          }
        }
        if (supportsFeedNextPageUrl) {
          const effectiveFeedUrl =
            options.migratedRedirect?.url ?? currentFeedUrl;
          const effectiveNextPageUrl =
            sanitizedNextPageUrl &&
            effectiveFeedUrl &&
            normalizeFeedSourceUrl(sanitizedNextPageUrl) ===
              normalizeFeedSourceUrl(effectiveFeedUrl)
              ? null
              : sanitizedNextPageUrl;
          if (options.migratedRedirect) {
            feedUpdates.push('next_page_url = ?');
            feedValues.push(effectiveNextPageUrl);
            if (supportsFeedNextPageOffset) {
              feedUpdates.push('next_page_offset = 0');
            }
          } else if (effectiveNextPageUrl && !backfillExhausted) {
            feedUpdates.push(
              "next_page_url = CASE WHEN next_page_url IS NULL OR TRIM(next_page_url) = '' THEN ? ELSE next_page_url END",
            );
            feedValues.push(effectiveNextPageUrl);
            if (supportsFeedNextPageOffset) {
              feedUpdates.push(
                "next_page_offset = CASE WHEN next_page_url IS NULL OR TRIM(next_page_url) = '' THEN 0 ELSE next_page_offset END",
              );
            }
          }
        }
        feedUpdates.push(...metadataUpdates, 'updated_at = ?');
        feedValues.push(...metadataValues, completedAt, feedId);
        if (options.expectedUrl !== undefined) {
          feedValues.push(options.expectedUrl);
          db.prepare(
            `UPDATE feeds SET ${feedUpdates.join(', ')} WHERE id = ? AND url = ?`,
          ).run(...feedValues);
        } else {
          db.prepare(
            `UPDATE feeds SET ${feedUpdates.join(', ')} WHERE id = ?`,
          ).run(...feedValues);
        }
      } else {
        const shouldClearForNoNew = Boolean(
          options.clearCursorIfNoNewArticles && articlesNew === 0,
        );
        if (
          supportsFeedNextPageUrl &&
          (options.nextPageUrl !== undefined || shouldClearForNoNew)
        ) {
          const finalNextPageUrl = shouldClearForNoNew
            ? null
            : sanitizedNextPageUrl;
          const finalNextPageOffset =
            finalNextPageUrl !== null ? normalizedNextPageOffset : 0;
          const archiveFeedUpdates: string[] = ['next_page_url = ?'];
          const archiveFeedValues: (string | number | null)[] = [
            finalNextPageUrl,
          ];
          if (supportsFeedNextPageOffset) {
            archiveFeedUpdates.push('next_page_offset = ?');
            archiveFeedValues.push(finalNextPageOffset);
          }
          if (finalNextPageUrl === null && supportsSourceMetadata) {
            archiveFeedUpdates.push('source_metadata = ?');
            archiveFeedValues.push(
              writeBackfillExhaustedMetadata(currentFeedSourceMetadata, true),
            );
          }
          archiveFeedUpdates.push('updated_at = ?');
          archiveFeedValues.push(completedAt);

          const archiveWhereClauses: string[] = ['id = ?', 'enabled = 1'];
          archiveFeedValues.push(feedId);
          if (options.expectedUrl !== undefined) {
            archiveWhereClauses.push('url = ?');
            archiveFeedValues.push(options.expectedUrl);
          }
          if (options.expectedNextPageUrl !== undefined) {
            archiveWhereClauses.push('next_page_url IS ?');
            archiveFeedValues.push(options.expectedNextPageUrl);
          }
          if (
            options.expectedNextPageOffset !== undefined &&
            supportsFeedNextPageOffset
          ) {
            archiveWhereClauses.push('COALESCE(next_page_offset, 0) = ?');
            archiveFeedValues.push(options.expectedNextPageOffset);
          }
          const archiveUpdate = db
            .prepare(
              `UPDATE feeds SET ${archiveFeedUpdates.join(', ')} WHERE ${archiveWhereClauses.join(' AND ')}`,
            )
            .run(...archiveFeedValues);
          if (archiveUpdate.changes === 0) {
            return {
              canceled: true as const,
              disabled: false,
              articlesNew: 0,
            };
          }
        }
      }

      return { canceled: false as const, articlesNew };
    });
  });

  const txOutcome = withReadingInterestSnapshot(db, () => ingestTx.immediate());
  if (txOutcome.canceled) {
    return makeCanceledIngestResult(txOutcome.disabled);
  }
  const { articlesNew } = txOutcome;

  if (
    webhookDispatches.length > 0 ||
    articlesNew > 0 ||
    healedToFullArticleIds.size > 0
  ) {
    const postCommitFeed = db
      .prepare('SELECT enabled FROM feeds WHERE id = ?')
      .get(feedId) as { enabled: number | null } | undefined;
    if (postCommitFeed?.enabled) {
      if (!archiveMode) {
        for (const healedId of healedToFullArticleIds) {
          if (
            !crawlQueuedArticleIds.has(healedId) &&
            !aiQueuedArticleIds.has(healedId)
          ) {
            try {
              healedJobsQueued += queueFallbackScoringAfterTerminalCrawl(
                healedId,
                {
                  now: commitTimestamp,
                },
              );
            } catch (err) {
              recordAppError({
                source: 'feed.ingester.healed_origin.enqueue',
                error: err,
                details: { articleId: healedId, feedId },
              });
            }
          }
        }
      }
      if (!archiveMode && webhookDispatches.length > 0) {
        if (
          'dispatchWebhookEventsBatch' in webhooksMod &&
          typeof webhooksMod.dispatchWebhookEventsBatch === 'function'
        ) {
          const events: WebhookEvent[] = webhookDispatches.map(
            ({ articleId, payload: webhookPayload }) => ({
              type: 'article.ingested',
              timestamp: commitTimestamp,
              payload: webhookPayload,
              idempotencyKey: `article.ingested:${articleId}`,
            }),
          );
          void webhooksMod.dispatchWebhookEventsBatch(events).catch((error) => {
            recordAppError({
              source: 'feed.ingester.webhook',
              error,
              details: {
                feedId,
                articleIds: webhookDispatches.map((d) => d.articleId),
              },
            });
          });
        } else {
          for (const {
            articleId,
            payload: webhookPayload,
          } of webhookDispatches) {
            void webhooksMod
              .dispatchWebhookEvent({
                type: 'article.ingested',
                timestamp: commitTimestamp,
                payload: webhookPayload,
                idempotencyKey: `article.ingested:${articleId}`,
              })
              .catch((error) => {
                recordAppError({
                  source: 'feed.ingester.webhook',
                  error,
                  details: { feedId, articleId },
                });
              });
          }
        }
      }

      if (articlesNew > 0) {
        broadcast('new_articles', {
          feedId,
          count: articlesNew,
          articles: newArticleIds,
        });
      }
    }
  }

  const jobsQueued =
    crawlQueuedArticleIds.size + aiJobsQueued + healedJobsQueued;

  return {
    success: true,
    articlesFound: fetchResult.items.length,
    articlesNew,
    jobsQueued,
    aiEligibilityMutated: articlesNew > 0 || aiPromptMutated,
    status: 'completed',
    feedTitle: coercedTitle,
    feedDescription: coercedDescription,
    feedLink: fetchResult.link,
    feedImageUrl: fetchResult.imageUrl,
  };
}
