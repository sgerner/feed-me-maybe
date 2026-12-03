import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { normalizeSourceUrl } from '#lib/server/source-url.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  fetchFeed,
  getRawFetchedItemBodies,
  type FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { isPermanentSafeFetchError } from '#lib/server/network.ts';
import {
  isRedditUrl,
  normalizeRedditUrl,
  fetchRedditSource,
} from '#lib/server/sources/reddit.ts';
import * as preferencesMod from '#lib/server/preferences.ts';
import {
  coerceText,
  parseJsonTextArray,
  stripHtml,
} from '#lib/server/normalization.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { dispatchWebhookEvent } from '#lib/server/webhooks.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { recordAppError } from '#lib/server/logging.ts';
import {
  doesCrawlPayloadMatchSettings,
  enqueueAiProcessBatch,
  enqueueArticleCrawlBatch,
  enqueueJevProcessBatch,
  isFailedArticleCrawlInCooldown,
  normalizeCrawlSettings,
} from '#lib/server/feed/job-queue.ts';
import {
  isArticleBodyOrigin,
  normalizePersistedBodyOrigin,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  normalizeFeedUrl,
  parseRedditSourceMetadata,
} from '#lib/server/feed-management.ts';
import crypto from 'node:crypto';

const MAX_AUTHOR_LENGTH = 512;

interface IngestOptions {
  feedId: string;
  force?: boolean;
  countFailure?: boolean;
}

interface IngestResult {
  success: boolean;
  articlesFound: number;
  articlesNew: number;
  skipped?: boolean;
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

export function normalizeArticleUrl(value: string): string {
  return normalizeSourceUrl(value, true, true);
}
function normalizeGuid(value: string | undefined): string {
  return String(value || '').trim();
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

export function generateArticleId(
  feedId: string,
  url: string,
  title: string,
  guid?: string,
): string {
  const normalizedGuid = normalizeGuid(guid);
  const identity = normalizedGuid
    ? `${feedId}|guid|${normalizedGuid}`
    : `${feedId}|url|${normalizeArticleUrl(url)}|title|${title.trim().toLowerCase()}`;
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
const WEBHOOK_SELECT_CHUNK_SIZE = 500;
const ALLOWED_WEBHOOK_EVENTS = new Set([
  'article.saved',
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

export async function ingestFeed(
  options: IngestOptions,
): Promise<IngestResult> {
  const db = getDb();
  const { feedId } = options;

  const feedRecord = db
    .prepare(
      'SELECT url, enabled, etag, last_modified_header, fetch_count_since_change, custom_title, source_type, source_metadata, use_proxy FROM feeds WHERE id = ?',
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
      }
    | undefined;

  if (!feedRecord) {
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

  if (!feedRecord.enabled) {
    return {
      success: true,
      articlesFound: 0,
      articlesNew: 0,
      skipped: true,
      status: 'completed',
      error: 'Feed is disabled',
    };
  }

  const startedAt = Date.now();
  const logId = db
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

      const activeFetch = db
        .prepare(
          `
            SELECT id FROM feed_fetch_logs
            WHERE feed_id = ? AND status IN ('pending', 'fetching')
            LIMIT 1
          `,
        )
        .get(feedId) as { id: string } | undefined;
      if (activeFetch) return null;

      const nextLogId = crypto.randomUUID();
      db.prepare(
        'INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(nextLogId, feedId, 'fetching', startedAt, startedAt);
      db.prepare(
        "UPDATE feeds SET last_fetch_status = 'fetching', last_fetch_at = ?, updated_at = ? WHERE id = ?",
      ).run(startedAt, startedAt, feedId);
      return nextLogId;
    })
    .immediate() as string | null;

  if (!logId) {
    return {
      success: true,
      articlesFound: 0,
      articlesNew: 0,
      skipped: true,
      status: 'already_running',
      error: 'Feed refresh already in progress',
    };
  }

  const sourceType = feedRecord.source_type || 'rss';
  try {
    const sourceMetadata = parseRedditSourceMetadata(
      feedRecord.source_metadata,
    );
    const canonicalUrl =
      sourceType === 'reddit'
        ? sourceMetadata.originalUrl || feedRecord.url
        : normalizeFeedUrl(feedRecord.url);
    const proxyBaseUrl = getConfiguredProxyBaseUrl();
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
      });
    } else {
      fetchResult = await fetchFeed(canonicalUrl, {
        etag: options.force ? undefined : feedRecord.etag || undefined,
        lastModified: options.force
          ? undefined
          : feedRecord.last_modified_header || undefined,
        proxyBaseUrl: feedRecord.use_proxy ? proxyBaseUrl : undefined,
      });
    }

    const current = db
      .prepare('SELECT url, enabled FROM feeds WHERE id = ?')
      .get(feedId) as { url: string; enabled: number | null } | undefined;
    if (!current || !current.enabled || current.url !== feedRecord.url) {
      db.prepare(
        'UPDATE feed_fetch_logs SET status = ?, completed_at = ? WHERE id = ?',
      ).run('success', Date.now(), logId);
      return {
        success: true,
        articlesFound: 0,
        articlesNew: 0,
        ...(!current?.enabled ? { skipped: true } : {}),
        status: 'completed',
      };
    }

    if (sourceType === 'reddit') {
      const normalizedUrl = normalizeRedditUrl(canonicalUrl).normalizedUrl;
      if (feedRecord.url !== normalizedUrl) {
        const duplicateFeed = db
          .prepare('SELECT id FROM feeds WHERE url = ? AND id != ?')
          .get(normalizedUrl, feedId) as { id: string } | undefined;
        if (!duplicateFeed) {
          db.prepare(
            'UPDATE feeds SET url = ?, updated_at = ? WHERE id = ?',
          ).run(normalizedUrl, Date.now(), feedId);
        }
      }
    } else if (feedRecord.url !== canonicalUrl) {
      const duplicateFeed = db
        .prepare('SELECT id FROM feeds WHERE url = ? AND id != ?')
        .get(canonicalUrl, feedId) as { id: string } | undefined;
      if (!duplicateFeed) {
        db.prepare('UPDATE feeds SET url = ?, updated_at = ? WHERE id = ?').run(
          canonicalUrl,
          Date.now(),
          feedId,
        );
      }
    }

    if (fetchResult.notModified) {
      db.prepare(
        'UPDATE feed_fetch_logs SET status = ?, articles_found = 0, articles_new = 0, completed_at = ? WHERE id = ?',
      ).run('success', Date.now(), logId);
      db.prepare(
        "UPDATE feeds SET last_fetch_status = 'success', error_count = 0, last_error = '', fetch_count_since_change = ?, updated_at = ? WHERE id = ?",
      ).run(
        (feedRecord?.fetch_count_since_change || 0) + 1,
        Date.now(),
        feedId,
      );
      return {
        success: true,
        articlesFound: 0,
        articlesNew: 0,
        status: 'completed',
      };
    }

    if (!fetchResult.success) {
      db.prepare(
        'UPDATE feed_fetch_logs SET status = ?, error_message = ?, completed_at = ? WHERE id = ?',
      ).run('error', fetchResult.error || 'Unknown error', Date.now(), logId);
      db.prepare(
        "UPDATE feeds SET last_fetch_status = 'error', last_error = ?, error_count = COALESCE(error_count, 0) + ?, updated_at = ? WHERE id = ?",
      ).run(
        fetchResult.error || 'Unknown error',
        options.countFailure === false ? 0 : 1,
        Date.now(),
        feedId,
      );
      recordAppError({
        source: 'feed.ingester.fetch',
        error: fetchResult.error || 'Unknown error',
        details: {
          feedId,
          sourceType,
          proxyEnabled,
          proxyConfigured: Boolean(proxyBaseUrl),
          canonicalUrl,
          httpStatus: fetchResult.httpStatus ?? null,
        },
      });
      return {
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: fetchResult.error,
        ...(fetchResult.httpStatus !== undefined
          ? { httpStatus: fetchResult.httpStatus }
          : {}),
        retryAt: fetchResult.retryAt,
        permanentFailure: Boolean(
          fetchResult.permanentFailure || fetchResult.httpStatus === 410,
        ),
      };
    }

    return commitFetchedFeedResult({
      feedId,
      fetchResult,
      logId,
      customTitle: Boolean(feedRecord?.custom_title),
      fetchCountSinceChange: feedRecord?.fetch_count_since_change || 0,
    });
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : 'Feed ingestion failed';
    db.prepare(
      'UPDATE feed_fetch_logs SET status = ?, error_message = ?, completed_at = ? WHERE id = ?',
    ).run('error', errorMessage, Date.now(), logId);
    db.prepare(
      "UPDATE feeds SET last_fetch_status = 'error', last_error = ?, error_count = COALESCE(error_count, 0) + ?, updated_at = ? WHERE id = ?",
    ).run(
      errorMessage,
      options.countFailure === false ? 0 : 1,
      Date.now(),
      feedId,
    );
    recordAppError({
      source: 'feed.ingester.transaction',
      error: err,
      details: { feedId, sourceType },
    });
    return {
      success: false,
      articlesFound: 0,
      articlesNew: 0,
      error: errorMessage,
      ...(isPermanentSafeFetchError(err) ? { permanentFailure: true } : {}),
    };
  }
}

export function commitFetchedFeedResult(options: {
  feedId: string;
  fetchResult: FetchResult;
  logId?: string | null;
  startedAt?: number;
  customTitle?: boolean;
  fetchCountSinceChange?: number;
}): IngestResult {
  const db = getDb();
  const { feedId, fetchResult } = options;
  const startedAt = options.startedAt ?? Date.now();

  const coercedTitle = coerceText(fetchResult.title) || undefined;
  const coercedDescription = coerceText(fetchResult.description) || undefined;

  const metadataUpdates: string[] = [];
  const metadataValues: (string | number | null)[] = [];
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
    metadataValues.push(fetchResult.link);
  }
  if (fetchResult.imageUrl) {
    metadataUpdates.push('icon_url = ?');
    metadataValues.push(fetchResult.imageUrl);
  }

  metadataUpdates.push('etag = ?', 'last_modified_header = ?');
  metadataValues.push(
    fetchResult.etag || null,
    fetchResult.lastModified || null,
  );

  const newArticleIds: string[] = [];
  const webhookArticles: Record<string, unknown>[] = [];
  const aiQueuedArticleIds = new Set<string>();
  const crawlQueuedArticleIds = new Set<string>();
  const rankingArticleIds = new Set<string>();
  const queueAi = fetchResult.items.length > 0 && isAiProcessingConfigured();
  const supportsExternalUrl = hasArticleColumn('external_url');
  const supportsCommentsUrl = hasArticleColumn('comments_url');
  const supportsBodyOrigin = hasArticleColumn('body_origin');
  const supportsCssSelector = hasFeedColumn('css_selector');
  const supportsUseProxy = hasFeedColumn('use_proxy');
  const feedCrawlConfig = hasFeedColumn('fetch_full_text')
    ? (db
        .prepare(
          `SELECT enabled, fetch_full_text,
                  ${supportsCssSelector ? 'css_selector' : "'' AS css_selector"},
                  ${supportsUseProxy ? 'use_proxy' : '0 AS use_proxy'}
           FROM feeds WHERE id = ?`,
        )
        .get(feedId) as
        | {
            enabled: number | null;
            fetch_full_text: number | null;
            css_selector: string | null;
            use_proxy: number | null;
          }
        | undefined)
    : undefined;
  const crawlSettings = normalizeCrawlSettings({
    cssSelector: feedCrawlConfig?.css_selector,
    useProxy: feedCrawlConfig?.use_proxy,
  });
  const queueFullTextCrawl = Boolean(
    fetchResult.items.length > 0 &&
    feedCrawlConfig?.enabled &&
    feedCrawlConfig?.fetch_full_text,
  );

  const ingestTx = db.transaction(() => {
    const logId = options.logId ?? crypto.randomUUID();
    if (!options.logId) {
      db.prepare(
        'INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(logId, feedId, 'fetching', startedAt, startedAt);
    }

    let articlesNew = 0;
    const batchFetchedAt = Date.now();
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
      body_origin: string | null;
      has_upgraded_crawl_job: number;
      read: number;
      saved: number;
      hidden: number;
      rejected: number;
      thumbs_down: number;
      author: string | null;
      categories: string | null;
      external_url: string | null;
      comments_url: string | null;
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
                 ${supportsBodyOrigin ? 'body_origin' : "'' AS body_origin"},
                 CASE WHEN id IN (
                   SELECT CASE WHEN json_valid(payload) = 1
                               THEN json_extract(payload, '$.articleId') END
                   FROM jobs
                   WHERE type = 'article_crawl'
                     AND status = 'completed'
                     AND json_valid(payload) = 1
                     AND json_extract(payload, '$.articleId') IS NOT NULL
                     AND json_valid(result) = 1
                     AND COALESCE(json_extract(result, '$.upgraded'), 0) = 1
                 ) THEN 1 ELSE 0 END AS has_upgraded_crawl_job,
                 COALESCE(read, 0) AS read,
                 COALESCE(saved, 0) AS saved,
                 COALESCE(hidden, 0) AS hidden,
                 COALESCE(rejected, 0) AS rejected,
                 COALESCE(thumbs_down, 0) AS thumbs_down,
                 author, categories,
                 ${supportsExternalUrl ? 'external_url' : "'' AS external_url"},
                 ${supportsCommentsUrl ? 'comments_url' : "'' AS comments_url"}
          FROM articles WHERE feed_id = ?
        `,
      )
      .all(feedId) as ExistingArticle[];
    const readExistingContent = db.prepare(
      'SELECT content FROM articles WHERE id = ?',
    );
    const existingByUrl = new Map<string, ExistingArticle[]>();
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

    for (const row of existingRows) {
      existingById.set(row.id, row);
      addToUrlIndex(normalizeArticleUrl(row.url), row);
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

    const guidToUrls = new Map<string, Set<string>>();
    for (const item of fetchResult.items) {
      if (!item.url) continue;
      const rawGuid = normalizeGuid(item.guid);
      const normalizedUrl = normalizeArticleUrl(item.url);
      if (!rawGuid || !normalizedUrl) continue;
      let urls = guidToUrls.get(rawGuid);
      if (!urls) {
        urls = new Set();
        guidToUrls.set(rawGuid, urls);
      }
      urls.add(normalizedUrl);
    }
    const nonUniqueGuids = new Set<string>();
    for (const [candidateGuid, urls] of guidToUrls) {
      if (urls.size > 1) nonUniqueGuids.add(candidateGuid);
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
    const preparedItems: PreparedItem[] = [];
    for (let itemIndex = 0; itemIndex < fetchResult.items.length; itemIndex++) {
      const item = fetchResult.items[itemIndex];
      if (!item.url) continue;
      const normalizedUrl = normalizeArticleUrl(item.url);
      const rawGuid = normalizeGuid(item.guid);
      const guid = rawGuid && !nonUniqueGuids.has(rawGuid) ? rawGuid : '';
      if (guid) {
        if (seenGuidsInFetch.has(guid)) continue;
        seenGuidsInFetch.add(guid);
      }
      const articleId = generateArticleId(
        feedId,
        normalizedUrl,
        item.title,
        guid,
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

    const titlesMatch = (a: string | null | undefined, b: string | undefined) =>
      (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();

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
          )
        );
      }
      return (
        candidates.find(
          (candidate) => !normalizeGuid(candidate.guid || undefined),
        ) || candidates.find((candidate) => titlesMatch(candidate.title, title))
      );
    };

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

    const matchedPairs: Array<{
      existing: ExistingArticle;
      prepared: PreparedItem;
    }> = [];
    for (const prepared of preparedItems) {
      const match = prepared.guid
        ? findGuidMatch(prepared.guid) ||
          existingById.get(prepared.articleId) ||
          existingById.get(prepared.legacyId) ||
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
      if (match) {
        matchedPairs.push({ existing: match, prepared });
      }
    }

    const activeCrawlIds = new Set<string>();
    const blockedCrawlIds = new Set<string>();
    if (queueFullTextCrawl && matchedPairs.length > 0) {
      const crawlCheckIds = [
        ...new Set(
          matchedPairs
            .filter(
              ({ existing }) =>
                !existing.hidden && !existing.rejected && !existing.thumbs_down,
            )
            .map(({ existing }) => existing.id),
        ),
      ];
      if (crawlCheckIds.length > 0) {
        const crawlRows = db
          .prepare(
            `SELECT json_extract(j.payload, '$.articleId') AS article_id,
                    j.status,
                    j.payload,
                    j.result,
                    j.completed_at,
                    j.created_at,
                    j.rowid AS job_rowid
             FROM jobs j
             WHERE j.type = 'article_crawl'
               AND CASE WHEN json_valid(j.payload) = 1
                        THEN json_extract(j.payload, '$.articleId') END IN (
                 SELECT value FROM json_each(?)
               )
             ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.rowid DESC`,
          )
          .all(JSON.stringify(crawlCheckIds)) as Array<{
          article_id: string;
          status: string;
          payload: string | null;
          result: string | null;
          completed_at: number | null;
          created_at: number;
          job_rowid: number;
        }>;
        const grouped = new Map<string, typeof crawlRows>();
        for (const row of crawlRows) {
          const list = grouped.get(row.article_id);
          if (list) list.push(row);
          else grouped.set(row.article_id, [row]);
        }
        for (const [articleId, rows] of grouped) {
          const active = rows.filter(
            (r) => r.status === 'queued' || r.status === 'processing',
          );
          if (active.length > 0) {
            activeCrawlIds.add(articleId);
            if (
              active.some((r) =>
                doesCrawlPayloadMatchSettings(r.payload, crawlSettings),
              )
            ) {
              blockedCrawlIds.add(articleId);
            }
            continue;
          }
          const latestSettled = rows.find(
            (r) => r.status === 'completed' || r.status === 'failed',
          );
          if (
            latestSettled &&
            doesCrawlPayloadMatchSettings(latestSettled.payload, crawlSettings)
          ) {
            if (
              latestSettled.status === 'completed' ||
              isFailedArticleCrawlInCooldown(latestSettled, batchFetchedAt)
            ) {
              blockedCrawlIds.add(articleId);
            }
          }
        }
      }
    }

    const storedContentById = new Map<string, string | null>();
    const contentPreloadIds = new Set<string>();
    for (const { existing, prepared } of matchedPairs) {
      const knownOrigin = isArticleBodyOrigin(existing.body_origin)
        ? existing.body_origin
        : existing.has_upgraded_crawl_job
          ? 'crawled'
          : undefined;
      if (
        queueFullTextCrawl &&
        !existing.hidden &&
        !existing.rejected &&
        !existing.thumbs_down &&
        !existing.read &&
        !(existing.saved && existing.has_content) &&
        !blockedCrawlIds.has(existing.id) &&
        !knownOrigin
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
        (Boolean(
          prepared.guid &&
          existing.guid &&
          getRedditLegacyIdSuffix(normalizeGuid(existing.guid)) &&
          getRedditCanonicalIdSuffix(prepared.guid) &&
          areRedditGuidAliases(normalizeGuid(existing.guid), prepared.guid),
        ) ||
          !(existing.saved && existing.has_content)) &&
        existing.has_content
      ) {
        const isGuidCandidate =
          Boolean(prepared.guid) &&
          normalizeGuid(existing.guid || undefined) === prepared.guid;
        const isCrawledBody =
          existing.body_origin === 'crawled' ||
          (!existing.body_origin && Boolean(existing.has_upgraded_crawl_job));
        const lowerLength = Number(existing.content_length_lower || 0);
        const candidateRaw = rawBodies
          ? rawBodies.rawContent
          : prepared.item.content!;
        if (isGuidCandidate && !isCrawledBody) {
          if (candidateRaw.length !== lowerLength || !rawBodies) {
            contentPreloadIds.add(existing.id);
            continue;
          }
        }
        const tagCount = rawBodies
          ? candidateRaw.match(/<(?:a|img|source)\b/gi)?.length || 0
          : 0;
        const maxPossibleLen = rawBodies
          ? candidateRaw.length + tagCount * (rawBodies.contentBase.length + 50)
          : candidateRaw.length;
        if (
          maxPossibleLen > lowerLength + 50 ||
          (candidateRaw.length !== lowerLength &&
            hasArticleAnalysisText(null, candidateRaw))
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
      const { item, normalizedUrl, guid } = prepared;
      const rawBodies = getRawFetchedItemBodies(item);
      let needsUpdate = false;
      let rankingInputChanged = false;
      let upgradedLegacyRedditGuid = false;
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

      const existingGuidBefore = normalizeGuid(existing.guid || undefined);
      const effectiveGuid = existingGuidBefore || guid;
      if (existing.url !== normalizedUrl) {
        const urlCollision = effectiveGuid
          ? undefined
          : (db
              .prepare(
                "SELECT id FROM articles WHERE feed_id = ? AND url = ? AND id != ? AND (guid IS NULL OR guid = '')",
              )
              .get(feedId, normalizedUrl, existing.id) as
              { id: string } | undefined);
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

      if (!existingGuidBefore && guid) {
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
      const isRedditCanonicalGuid = Boolean(
        guid && getRedditCanonicalIdSuffix(guid),
      );

      if (
        ((!existing.title || existing.title === 'Untitled') && item.title) ||
        (isPopulatedGuidMatch &&
          Boolean(item.title) &&
          item.title !== existing.title)
      ) {
        articleUpdates.push('title = ?');
        params.push(item.title);
        existing.title = item.title;
        needsUpdate = true;
        rankingInputChanged = true;
      }

      const boundedAuthor = item.author
        ? item.author.slice(0, MAX_AUTHOR_LENGTH)
        : '';
      const normalizeAuthorComparison = (val: string | null | undefined) =>
        isRedditCanonicalGuid
          ? (val || '').trim().replace(/^\/?(?=u\/)/i, '')
          : (val || '').trim();
      if (
        (!existing.author && boundedAuthor) ||
        (isPopulatedGuidMatch &&
          (!isRedditCanonicalGuid || upgradedLegacyRedditGuid) &&
          boundedAuthor &&
          normalizeAuthorComparison(boundedAuthor) !==
            normalizeAuthorComparison(existing.author)) ||
        (upgradedLegacyRedditGuid &&
          !boundedAuthor &&
          (existing.author === 'u/[deleted]' ||
            existing.author === 'u/[removed]'))
      ) {
        articleUpdates.push('author = ?');
        params.push(boundedAuthor);
        existing.author = boundedAuthor || null;
        needsUpdate = true;
        rankingInputChanged = true;
      }

      const isCrawledBody =
        existing.body_origin === 'crawled' ||
        (!existing.body_origin && Boolean(existing.has_upgraded_crawl_job));

      let shouldUpgradeContent = false;
      const hasCandidateContent = rawBodies
        ? Boolean(rawBodies.rawContent)
        : Boolean(item.content);
      if (
        hasCandidateContent &&
        (upgradedLegacyRedditGuid || !(existing.saved && existing.has_content))
      ) {
        if (!existing.has_content) {
          const newLen = item.content?.length || 0;
          shouldUpgradeContent = newLen > 0;
        } else {
          if (
            isPopulatedGuidMatch &&
            !isRedditCanonicalGuid &&
            !isCrawledBody &&
            !existing.saved
          ) {
            if (
              !rawBodies ||
              rawBodies.rawContent !== (getStoredContent() || '')
            ) {
              const newContent = item.content || '';
              shouldUpgradeContent =
                newContent.length > 0 &&
                newContent !== (getStoredContent() || '');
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
              (!rawBodies || candidateRaw !== (getStoredContent() || ''))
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
              !isCrawledBody
            ) {
              const newContent = item.content || '';
              const stored = getStoredContent() || '';
              if (newContent && newContent !== stored) {
                const existingTextLen = stripHtml(stored).length;
                const newTextLen = stripHtml(newContent).length;
                const upgradesUnformattedMarkdown =
                  newTextLen >= existingTextLen &&
                  !/<[a-z][\s\S]*>/i.test(stored) &&
                  /<[a-z][\s\S]*>/i.test(newContent);
                shouldUpgradeContent =
                  newTextLen > existingTextLen ||
                  existingTextLen === 0 ||
                  upgradesUnformattedMarkdown;
              }
            }

            if (
              !shouldUpgradeContent &&
              candidateRaw.length !== lowerLength &&
              hasArticleAnalysisText(null, candidateRaw) &&
              (!rawBodies || candidateRaw !== (getStoredContent() || ''))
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
      }

      const rawSummaryCandidate = rawBodies ? rawBodies.rawSummary : undefined;
      const existingSummary = existing.summary || '';
      const isLongTagFreeSummary =
        Boolean(rawBodies) &&
        (rawSummaryCandidate || '').length > 500 &&
        !/<\/?[a-z!][^>]*>/i.test(rawSummaryCandidate || '') &&
        !/<\/?[a-z!][^>]*>/i.test(existingSummary);
      const mayNeedSummary =
        !shouldUpgradeContent &&
        (!existing.has_summary
          ? Boolean(rawBodies ? rawSummaryCandidate : item.summary)
          : isPopulatedGuidMatch &&
            Boolean(rawBodies ? rawSummaryCandidate : item.summary) &&
            (upgradedLegacyRedditGuid ||
              !rawBodies ||
              (rawSummaryCandidate !== existingSummary &&
                (!isLongTagFreeSummary ||
                  stripHtml(rawSummaryCandidate || '')
                    .slice(0, 500)
                    .trim() !==
                    stripHtml(existingSummary).slice(0, 500).trim()))));

      if (mayNeedSummary) {
        const sanitizedSummary = item.summary;
        const addsSummary = !existing.has_summary && Boolean(sanitizedSummary);
        const updatesGuidSummary =
          isPopulatedGuidMatch &&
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
            !isCrawledBody &&
            sanitizedSummary
          ) {
            const inferredOrigin = existing.has_content
              ? normalizePersistedBodyOrigin(
                  undefined,
                  sanitizedSummary,
                  getStoredContent() || '',
                )
              : 'summary';
            articleUpdates.push('body_origin = ?');
            params.push(inferredOrigin);
            existing.body_origin = inferredOrigin;
          }
          needsUpdate = true;
          rankingInputChanged = true;
        }
      }

      if (item.categories.length > 0) {
        const hasExistingCategories =
          parseJsonTextArray(existing.categories).length > 0;
        const serializedCategories = JSON.stringify(item.categories);
        if (
          !hasExistingCategories ||
          (isPopulatedGuidMatch &&
            (!isRedditCanonicalGuid || upgradedLegacyRedditGuid) &&
            existing.categories !== serializedCategories)
        ) {
          articleUpdates.push('categories = ?');
          params.push(serializedCategories);
          existing.categories = serializedCategories;
          needsUpdate = true;
          rankingInputChanged = true;
        }
      }

      if (
        (!existing.image_url && item.imageUrl) ||
        (isPopulatedGuidMatch &&
          (!existing.saved || upgradedLegacyRedditGuid) &&
          (!isCrawledBody || shouldUpgradeContent) &&
          item.imageUrl &&
          item.imageUrl !== existing.image_url)
      ) {
        articleUpdates.push('image_url = ?');
        params.push(item.imageUrl);
        existing.image_url = item.imageUrl;
        needsUpdate = true;
      }

      if (
        supportsExternalUrl &&
        ((!existing.external_url && item.externalUrl) ||
          (isPopulatedGuidMatch &&
            item.externalUrl &&
            item.externalUrl !== existing.external_url))
      ) {
        articleUpdates.push('external_url = ?');
        params.push(item.externalUrl);
        existing.external_url = item.externalUrl;
        needsUpdate = true;
      }

      if (supportsCommentsUrl && !existing.comments_url && item.commentsUrl) {
        articleUpdates.push('comments_url = ?');
        params.push(item.commentsUrl);
        existing.comments_url = item.commentsUrl;
        needsUpdate = true;
      }

      if (shouldUpgradeContent) {
        const upgradedContent = item.content;
        articleUpdates.push('content = ?');
        params.push(upgradedContent);
        storedContentById.set(existing.id, upgradedContent ?? null);
        existing.has_content = upgradedContent ? 1 : 0;
        existing.content_length_lower = Array.from(
          upgradedContent || '',
        ).length;
        existing.content_length_upper = Buffer.byteLength(
          upgradedContent || '',
          'utf8',
        );
        if (
          existing.body_origin === 'crawled' ||
          existing.has_upgraded_crawl_job
        ) {
          existing.has_upgraded_crawl_job = 0;
          db.prepare(
            `UPDATE jobs
             SET result = json_set(result, '$.upgraded', json('false'))
             WHERE type = 'article_crawl'
               AND status = 'completed'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.articleId') = ?
               AND json_valid(result) = 1
               AND COALESCE(json_extract(result, '$.upgraded'), 0) = 1`,
          ).run(existing.id);
        }
        const upgradedSummary = item.summary;
        if (upgradedSummary) {
          articleUpdates.push('summary = ?');
          params.push(upgradedSummary);
          existing.summary = upgradedSummary;
          existing.has_summary = 1;
        }
        if (supportsBodyOrigin) {
          const nextOrigin = normalizePersistedBodyOrigin(
            item.bodyOrigin,
            upgradedSummary || existing.summary || '',
            upgradedContent || '',
          );
          articleUpdates.push('body_origin = ?');
          params.push(nextOrigin);
          existing.body_origin = nextOrigin;
        }
        needsUpdate = true;
        rankingInputChanged = true;
      }

      if (needsUpdate) {
        params.push(existing.id);
        db.prepare(
          `UPDATE articles SET ${articleUpdates.join(', ')}, updated_at = ? WHERE id = ?`,
        ).run(...params.slice(0, -1), Date.now(), params.at(-1));
      }

      let existingVisible =
        !existing.hidden && !existing.rejected && !existing.thumbs_down;
      let hasActiveCrawl = activeCrawlIds.has(existing.id);

      if (rankingInputChanged) {
        db.prepare(
          `UPDATE articles
           SET jev_score = NULL, jev_processed_at = NULL, jev_error = ''
           WHERE id = ?`,
        ).run(existing.id);
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'jev_process' AND status != 'processing'
             AND CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.articleId') END = ?`,
        ).run(existing.id);
        if (queueAi) {
          db.prepare(
            `UPDATE article_ai_metadata
             SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
             WHERE article_id = ?`,
          ).run(existing.id);
        }
        if (existingVisible && !existing.read && !existing.saved) {
          preferencesMod.applyPreferenceModelToArticle(existing.id);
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
        }
        preferencesMod.updateHeuristicScore(existing.id);
        refreshCombinedScore(existing.id);
        if (existingVisible) rankingArticleIds.add(existing.id);
      }

      if (
        queueFullTextCrawl &&
        existingVisible &&
        !existing.read &&
        !(existing.saved && existing.has_content) &&
        !blockedCrawlIds.has(existing.id)
      ) {
        let origin = isArticleBodyOrigin(existing.body_origin)
          ? existing.body_origin
          : existing.has_upgraded_crawl_job
            ? 'crawled'
            : undefined;
        if (!origin) {
          origin = resolveArticleBodyOrigin({
            bodyOrigin: item.bodyOrigin,
            summary: existing.summary,
            content: getStoredContent(),
          });
        }
        if (shouldCrawlArticleBody(origin, crawlSettings.cssSelector)) {
          crawlCandidateIds.push(existing.id);
          blockedCrawlIds.add(existing.id);
          activeCrawlIds.add(existing.id);
          hasActiveCrawl = true;
        }
      }

      if (hasActiveCrawl) {
        crawlQueuedArticleIds.add(existing.id);
      }

      const shouldQueueAi =
        !hasActiveCrawl &&
        queueAi &&
        existingVisible &&
        rankingInputChanged &&
        (Boolean(existing.has_content) ||
          Boolean(existing.has_summary) ||
          hasArticleAnalysisText(
            rawBodies ? rawBodies.rawSummary : item.summary,
            rawBodies ? rawBodies.rawContent : item.content,
          ));
      if (shouldQueueAi) {
        aiCandidateIds.push(existing.id);
        aiQueuedArticleIds.add(existing.id);
      }
    };

    const deferredItems: PreparedItem[] = [];
    for (const prepared of preparedItems) {
      if (!prepared.guid) {
        deferredItems.push(prepared);
        continue;
      }
      const guidMatch =
        findGuidMatch(prepared.guid) ||
        existingById.get(prepared.articleId) ||
        existingById.get(prepared.legacyId);
      if (guidMatch) {
        reconcileExisting(guidMatch, prepared);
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
      ...(supportsBodyOrigin ? ['body_origin'] : []),
      'image_url',
      ...(supportsExternalUrl ? ['external_url'] : []),
      ...(supportsCommentsUrl ? ['comments_url'] : []),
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
      bodyOrigin: ReturnType<typeof normalizePersistedBodyOrigin>;
      hasAnalysisText: boolean;
    }> = [];

    const flushPendingInserts = () => {
      if (!pendingInsertRows.length) return;
      const valuesSql = pendingInsertRows.map(() => rowPlaceholder).join(', ');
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
      const { item, itemIndex, normalizedUrl, guid, articleId, legacyId } =
        prepared;
      const existing =
        findUrlMatch(normalizedUrl, item.title, guid) ||
        existingById.get(articleId) ||
        existingById.get(legacyId);
      if (existing) {
        flushPendingInserts();
        reconcileExisting(existing, prepared);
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

      const sanitizedSummary = item.summary || '';
      const sanitizedContent = item.content || '';
      const bodyOrigin = normalizePersistedBodyOrigin(
        item.bodyOrigin,
        sanitizedSummary,
        sanitizedContent,
      );
      const boundedAuthor = item.author
        ? item.author.slice(0, MAX_AUTHOR_LENGTH)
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
        ...(supportsBodyOrigin ? [bodyOrigin] : []),
        item.imageUrl || '',
        ...(supportsExternalUrl ? [item.externalUrl || ''] : []),
        ...(supportsCommentsUrl ? [item.commentsUrl || ''] : []),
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
        bodyOrigin,
        hasAnalysisText:
          queueAi && hasArticleAnalysisText(sanitizedSummary, sanitizedContent),
      });
      storedContentById.set(articleId, sanitizedContent);

      const inserted: ExistingArticle = {
        id: articleId,
        url: normalizedUrl,
        guid: guid || null,
        title: item.title,
        summary: sanitizedSummary || null,
        image_url: item.imageUrl || null,
        content_length_lower: Array.from(sanitizedContent).length,
        content_length_upper: Buffer.byteLength(sanitizedContent, 'utf8'),
        has_content: sanitizedContent ? 1 : 0,
        has_summary: sanitizedSummary ? 1 : 0,
        body_origin: bodyOrigin,
        has_upgraded_crawl_job: 0,
        read: 0,
        saved: 0,
        hidden: 0,
        rejected: 0,
        thumbs_down: 0,
        author: boundedAuthor || null,
        categories: item.categories.length
          ? JSON.stringify(item.categories)
          : '[]',
        external_url: item.externalUrl || null,
        comments_url: item.commentsUrl || null,
      };
      existingById.set(articleId, inserted);
      addToUrlIndex(normalizedUrl, inserted);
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
      let batchHiddenIds: Set<string> | null = null;
      if (
        'applyPreferenceModelToArticles' in preferencesMod &&
        typeof preferencesMod.applyPreferenceModelToArticles === 'function'
      ) {
        const result = preferencesMod.applyPreferenceModelToArticles(
          newArticleIds,
          { db },
        );
        if (result instanceof Set) {
          batchHiddenIds = result;
        }
      } else {
        for (const articleId of newArticleIds) {
          preferencesMod.applyPreferenceModelToArticle(articleId);
        }
      }

      const visibilityById = new Map<
        string,
        { hidden: number; rejected: number; thumbs_down: number }
      >();
      if (batchHiddenIds === null) {
        for (
          let offset = 0;
          offset < newArticleIds.length;
          offset += ARTICLE_SELECT_CHUNK_SIZE
        ) {
          const chunk = newArticleIds.slice(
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

      for (const {
        articleId,
        bodyOrigin,
        hasAnalysisText,
      } of newlyInsertedMeta) {
        const isVisible =
          batchHiddenIds !== null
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
          const willCrawl =
            queueFullTextCrawl &&
            shouldCrawlArticleBody(bodyOrigin, crawlSettings.cssSelector);
          if (willCrawl) {
            crawlCandidateIds.push(articleId);
          } else if (queueAi && hasAnalysisText) {
            aiCandidateIds.push(articleId);
            aiQueuedArticleIds.add(articleId);
          }
          rankingArticleIds.add(articleId);
        } else {
          rankingArticleIds.delete(articleId);
          aiQueuedArticleIds.delete(articleId);
        }
      }
    }

    if (crawlCandidateIds.length > 0) {
      enqueueArticleCrawlBatch(crawlCandidateIds, {
        feedId,
        now: batchFetchedAt,
        stagger: true,
        queuedIds: crawlQueuedArticleIds,
        db,
      });
    }
    const readyAiCandidateIds = aiCandidateIds.filter(
      (id) => !crawlQueuedArticleIds.has(id),
    );
    for (const id of crawlQueuedArticleIds) {
      aiQueuedArticleIds.delete(id);
    }
    if (readyAiCandidateIds.length > 0) {
      enqueueAiProcessBatch(readyAiCandidateIds, {
        feedId,
        now: batchFetchedAt,
        db,
      });
    }

    if (
      newArticleIds.length > 0 &&
      hasEnabledWebhookForEvent('article.ingested')
    ) {
      const articlesById = new Map<string, Record<string, unknown>>();
      for (
        let offset = 0;
        offset < newArticleIds.length;
        offset += WEBHOOK_SELECT_CHUNK_SIZE
      ) {
        const chunk = newArticleIds.slice(
          offset,
          offset + WEBHOOK_SELECT_CHUNK_SIZE,
        );
        const rows = db
          .prepare(
            `SELECT * FROM articles WHERE id IN (${chunk.map(() => '?').join(', ')})`,
          )
          .all(...chunk) as Array<Record<string, unknown>>;
        for (const row of rows) {
          if (typeof row.id === 'string') {
            articlesById.set(row.id, row);
          }
        }
      }
      for (const articleId of newArticleIds) {
        const article = articlesById.get(articleId);
        if (article) webhookArticles.push(article);
      }
    }

    const completedAt = Date.now();
    db.prepare(
      'UPDATE feed_fetch_logs SET status = ?, articles_found = ?, articles_new = ?, completed_at = ? WHERE id = ?',
    ).run('success', fetchResult.items.length, articlesNew, completedAt, logId);

    const feedUpdates: string[] = [
      "last_fetch_status = 'success'",
      'last_fetch_at = COALESCE(last_fetch_at, ?)',
      'error_count = 0',
      "last_error = ''",
    ];
    const feedValues: (string | number | null)[] = [startedAt];
    if (articlesNew > 0) {
      feedUpdates.push('last_changed_at = ?', 'fetch_count_since_change = 0');
      feedValues.push(completedAt);
    } else {
      feedUpdates.push('fetch_count_since_change = ?');
      feedValues.push((options.fetchCountSinceChange || 0) + 1);
    }
    feedUpdates.push(...metadataUpdates, 'updated_at = ?');
    feedValues.push(...metadataValues, completedAt, feedId);
    db.prepare(`UPDATE feeds SET ${feedUpdates.join(', ')} WHERE id = ?`).run(
      ...feedValues,
    );

    return articlesNew;
  });

  const articlesNew = ingestTx();

  for (const article of webhookArticles) {
    void dispatchWebhookEvent({
      type: 'article.ingested',
      timestamp: Date.now(),
      payload: { article },
    }).catch((error) => {
      recordAppError({
        source: 'feed.ingester.webhook',
        error,
        details: { feedId, articleId: article.id },
      });
    });
  }

  if (articlesNew > 0) {
    broadcast('new_articles', {
      feedId,
      count: articlesNew,
      articles: newArticleIds,
    });
  }

  const jevArticleIds: string[] = [];
  for (const articleId of rankingArticleIds) {
    if (
      !aiQueuedArticleIds.has(articleId) &&
      !crawlQueuedArticleIds.has(articleId)
    ) {
      jevArticleIds.push(articleId);
    }
  }
  if (jevArticleIds.length > 0) {
    try {
      enqueueJevProcessBatch(jevArticleIds, { feedId });
    } catch (err) {
      recordAppError({
        source: 'feed.ingester.jev.enqueue',
        error: err,
        details: { articleIds: jevArticleIds, feedId },
      });
    }
  }

  return {
    success: true,
    articlesFound: fetchResult.items.length,
    articlesNew,
    status: 'completed',
    feedTitle: coercedTitle,
    feedDescription: coercedDescription,
    feedLink: fetchResult.link,
    feedImageUrl: fetchResult.imageUrl,
  };
}
