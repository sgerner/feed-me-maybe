import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { decrypt } from '#lib/server/ai/crypto.ts';
import {
  isArticleEligibleForInteractiveAi,
  settlePendingAiMetadataAsSkipped,
} from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { ProviderHttpError } from '#lib/server/ai/provider-error.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import type {
  PublisherArticleRequestOptions,
  PublisherArticleResult,
  PublisherFetchFailure,
} from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isSameHttpOrigin } from '#lib/server/feed-auth.ts';
import {
  hasArticleBodyOriginColumn,
  hasStoredArticleBody,
  inferBodyOriginFromText,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  queueFallbackScoringAfterTerminalCrawl,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { SafeFetchError } from '#lib/server/network.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import {
  countUserContentIds,
  restoresUserContentIds,
  sanitizeHtml,
} from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export type ArticleCrawlOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      selectorMatched?: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      selectorMatched?: boolean;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
    }
  | {
      status: 'failed';
      upgraded: false;
      error: string;
      retryable?: boolean;
      retryAt?: number;
      httpStatus?: number;
      ssrfBlocked?: boolean;
    };

export type ArticleContentUpgradeSource =
  'background_crawl' | 'crawl' | 'app_open' | 'manual' | 'archive';

export type ContentUpgradeOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      bodyReplaced: boolean;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: boolean;
      selectorMatched?: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      bodyReplaced: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: false;
      selectorMatched?: boolean;
    }
  | {
      status: 'skipped';
      upgraded: false;
      bodyReplaced: false;
      reason: string;
      queuedWork: false;
    }
  | {
      status: 'conflict';
      upgraded: false;
      bodyReplaced: false;
      queuedWork: false;
    };

export type CommitArticleContentUpgradeOutcome = ContentUpgradeOutcome;

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  title: string | null;
  author: string | null;
  categories: string | null;
  summary: string | null;
  content: string | null;
  body_origin: string | null;
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  thumbs_up: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_url: string;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  feed_auth_username: string | null;
  feed_auth_password: string | null;
  feed_cookie_header: string | null;
  feed_user_agent: string | null;
  feed_remove_selector: string | null;
  ai_analysis_status: string | null;
  ai_summary: string | null;
};

export { hasArticleBodyOriginColumn };

export function hasStoredFullArticleText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
}): boolean {
  const rawContent = typeof article.content === 'string' ? article.content : '';
  if (!hasStoredArticleBody(rawContent) || isStoredGarbageText(rawContent)) {
    return false;
  }

  const rawSummary = typeof article.summary === 'string' ? article.summary : '';
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: rawSummary || null,
    content: rawContent,
  });
  if (
    origin === 'crawled' &&
    rawSummary.trim().length > 0 &&
    stripHtml(rawContent) === stripHtml(rawSummary) &&
    inferBodyOriginFromText(rawSummary, rawContent) !== 'full'
  ) {
    return false;
  }
  return origin === 'full' || origin === 'crawled';
}

export function shouldExtractArticleFullText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
  saved?: unknown;
  feed_css_selector?: unknown;
  feed_remove_selector?: unknown;
}): boolean {
  const rawContent = typeof article.content === 'string' ? article.content : '';
  if (
    article.saved &&
    hasStoredArticleBody(rawContent) &&
    !isStoredGarbageText(rawContent)
  ) {
    return false;
  }
  if (!hasStoredArticleBody(rawContent) || isStoredGarbageText(rawContent)) {
    return true;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: rawContent,
  });
  const cssSelector =
    typeof article.feed_css_selector === 'string'
      ? article.feed_css_selector
      : null;
  const removeSelector =
    typeof article.feed_remove_selector === 'string'
      ? article.feed_remove_selector
      : null;
  return shouldCrawlArticleBody(origin, cssSelector, removeSelector);
}

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  const articleCols = getTableColumnNames(db, 'articles');
  const feedCols = getTableColumnNames(db, 'feeds');
  const bodyOriginExpr =
    articleCols.has('body_origin') || hasArticleBodyOriginColumn(db)
      ? 'a.body_origin'
      : "'' AS body_origin";
  const thumbsUpExpr = articleCols.has('thumbs_up')
    ? 'a.thumbs_up'
    : '0 AS thumbs_up';
  const feedUrlExpr = feedCols.has('url')
    ? 'f.url AS feed_url'
    : "'' AS feed_url";
  const authUsernameExpr = feedCols.has('auth_username')
    ? 'f.auth_username AS feed_auth_username'
    : 'NULL AS feed_auth_username';
  const authPasswordExpr = feedCols.has('auth_password')
    ? 'f.auth_password AS feed_auth_password'
    : 'NULL AS feed_auth_password';
  const cookieHeaderExpr = feedCols.has('cookie_header')
    ? 'f.cookie_header AS feed_cookie_header'
    : 'NULL AS feed_cookie_header';
  const userAgentExpr = feedCols.has('user_agent')
    ? 'f.user_agent AS feed_user_agent'
    : 'NULL AS feed_user_agent';
  const removeSelectorExpr = feedCols.has('remove_selector')
    ? 'f.remove_selector AS feed_remove_selector'
    : 'NULL AS feed_remove_selector';
  return db
    .prepare(
      `
        SELECT a.id, a.feed_id, a.title, a.author, a.categories,
               a.url, a.external_url, a.summary, a.content,
               ${bodyOriginExpr},
               a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
               ${thumbsUpExpr}, a.cleared_at,
               ${feedUrlExpr},
               f.enabled AS feed_enabled,
               f.use_proxy AS feed_use_proxy,
               f.fetch_full_text AS feed_fetch_full_text,
               f.css_selector AS feed_css_selector,
               ${authUsernameExpr},
               ${authPasswordExpr},
               ${cookieHeaderExpr},
               ${userAgentExpr},
               ${removeSelectorExpr},
               am.analysis_status AS ai_analysis_status,
               am.summary AS ai_summary
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as ArticleCrawlRow | undefined;
}

export function isArticleBlockedForBackgroundCrawl(
  row: Pick<
    ArticleCrawlRow,
    'id' | 'read' | 'hidden' | 'rejected' | 'thumbs_down' | 'cleared_at'
  >,
): boolean {
  if (row.cleared_at != null || row.rejected || row.thumbs_down) {
    return true;
  }
  if (!row.hidden) {
    return false;
  }
  // `hide_on_open = 'true'` marks read=1 and hidden=1 when opening an article
  // in app mode without an explicit `hide` interaction. Allow those reader-open
  // crawls to finish in the background while still skipping explicitly hidden
  // or unread model-hidden rows.
  if (Boolean(row.read) && !hasExplicitHide(row.id)) {
    return false;
  }
  return true;
}

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  options: {
    interactive?: boolean;
    force?: boolean;
    forceOverwrite?: boolean;
  } = {},
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (
    !options.force &&
    row.saved &&
    (Boolean(options.forceOverwrite) ||
      (hasStoredArticleBody(row.content) && !isStoredGarbageText(row.content)))
  ) {
    return { status: 'skipped', upgraded: false, reason: 'article_saved' };
  }
  if (!options.interactive) {
    if (
      !row.feed_enabled ||
      (!row.feed_fetch_full_text && !options.forceOverwrite && !options.force)
    ) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (isArticleBlockedForBackgroundCrawl(row)) {
      return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
    }
  }
  return null;
}

export function getArticlePublisherTargetUrl(
  row: Pick<ArticleCrawlRow, 'url' | 'external_url'>,
): string {
  return (row.external_url || '').trim() || row.url;
}

function normalizeThrownPublisherFailure(err: unknown): PublisherFetchFailure {
  if (err instanceof ProviderHttpError) {
    const retryable = err.status === 429 || err.status >= 500;
    return {
      error: err.message || `Publisher returned HTTP ${err.status}`,
      retryable,
      permanent: !retryable,
      reason: 'http_error',
      httpStatus: err.status,
      ...(typeof err.retryAt === 'number' && Number.isFinite(err.retryAt)
        ? { retryAt: Math.round(err.retryAt) }
        : {}),
      cause: err,
    };
  }
  const retryableFromObj =
    typeof (err as { retryable?: unknown })?.retryable === 'boolean'
      ? Boolean((err as { retryable: boolean }).retryable)
      : err instanceof SafeFetchError
        ? err.code === 'dns_failure'
        : true;
  const httpStatus =
    typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
      ? (err as { httpStatus: number }).httpStatus
      : undefined;
  const retryAt =
    typeof (err as { retryAt?: unknown })?.retryAt === 'number' &&
    Number.isFinite((err as { retryAt: number }).retryAt)
      ? Math.round((err as { retryAt: number }).retryAt)
      : undefined;
  const ssrfBlocked =
    Boolean((err as { ssrfBlocked?: unknown })?.ssrfBlocked) ||
    (err instanceof SafeFetchError &&
      (err.code === 'private_network' ||
        err.code === 'invalid_url' ||
        err.code === 'unsafe_redirect'));
  return {
    error:
      err instanceof Error && err.message
        ? err.message
        : 'Publisher request failed',
    retryable: retryableFromObj,
    permanent: !retryableFromObj,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
    cause: err,
  };
}

const ENCRYPTED_SECRET_PREFIX = 'v1:';

function revealStoredFeedSecret(stored: string | null | undefined): string {
  if (!stored) return '';
  if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) return stored;
  const separator = stored.indexOf(':', ENCRYPTED_SECRET_PREFIX.length);
  if (separator < 0) return '';
  return decrypt(
    stored.slice(separator + 1),
    stored.slice(ENCRYPTED_SECRET_PREFIX.length, separator),
  );
}

export function getTableColumnNames(
  db: ReturnType<typeof getDb>,
  tableName: 'feeds' | 'articles',
): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
      name?: string;
    }>;
    return new Set(
      rows
        .map((row) => (typeof row.name === 'string' ? row.name : ''))
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

export function readSchemaTolerantFeedPublisherAuth(
  db: ReturnType<typeof getDb>,
  feedId: string | null | undefined,
  targetUrl: string,
): {
  options?: Omit<PublisherArticleRequestOptions, 'removeSelector'>;
  hasSensitiveHeaders: boolean;
  secrets: string[];
} {
  if (!feedId) {
    return { hasSensitiveHeaders: false, secrets: [] };
  }
  const cols = getTableColumnNames(db, 'feeds');
  const hasAuthCols =
    cols.has('auth_username') ||
    cols.has('auth_password') ||
    cols.has('cookie_header') ||
    cols.has('user_agent');
  if (!hasAuthCols) {
    return { hasSensitiveHeaders: false, secrets: [] };
  }

  const selectCols = ['url'];
  if (cols.has('auth_username')) selectCols.push('auth_username');
  if (cols.has('auth_password')) selectCols.push('auth_password');
  if (cols.has('cookie_header')) selectCols.push('cookie_header');
  if (cols.has('user_agent')) selectCols.push('user_agent');
  if (cols.has('poll_suspended_reason')) {
    selectCols.push('poll_suspended_reason');
  }

  const row = db
    .prepare(`SELECT ${selectCols.join(', ')} FROM feeds WHERE id = ?`)
    .get(feedId) as
    | {
        url?: string | null;
        auth_username?: string | null;
        auth_password?: string | null;
        cookie_header?: string | null;
        user_agent?: string | null;
        poll_suspended_reason?: string | null;
      }
    | undefined;
  if (!row) {
    return { hasSensitiveHeaders: false, secrets: [] };
  }

  const authUsername = row.auth_username?.trim() || '';
  const authPassword = revealStoredFeedSecret(row.auth_password);
  const cookieHeader = revealStoredFeedSecret(row.cookie_header).trim();
  const userAgent = row.user_agent?.trim() || '';
  const secrets = [authPassword, cookieHeader].filter(Boolean);

  const feedUrl = row.url?.trim() || '';
  let feedOrigin = '';
  try {
    const parsed = new URL(feedUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      feedOrigin = parsed.origin;
    }
  } catch {
    feedOrigin = '';
  }

  const allowCredentials =
    Boolean(feedOrigin) &&
    row.poll_suspended_reason !== 'auth_redirect' &&
    isSameHttpOrigin(targetUrl, feedOrigin);

  const authorization =
    allowCredentials && (authUsername || authPassword)
      ? `Basic ${Buffer.from(`${authUsername}:${authPassword}`, 'utf8').toString('base64')}`
      : undefined;
  const cookie = allowCredentials && cookieHeader ? cookieHeader : undefined;
  const hasSensitiveHeaders = Boolean(authorization || cookie);

  if (!authorization && !cookie && !userAgent) {
    return { hasSensitiveHeaders: false, secrets };
  }

  return {
    options: {
      ...(feedOrigin ? { feedOrigin } : {}),
      ...(authorization ? { authorization } : {}),
      ...(cookie ? { cookie } : {}),
      ...(userAgent ? { userAgent } : {}),
    },
    hasSensitiveHeaders,
    secrets,
  };
}

async function fetchArticlePublisherWithDiagnostics(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & { feed_id?: string | null; feed_remove_selector?: string | null },
): Promise<{
  extracted: PublisherArticleResult | null;
  failure: PublisherFetchFailure | null;
}> {
  const targetUrl = getArticlePublisherTargetUrl(row);
  if (!targetUrl) {
    return {
      extracted: null,
      failure: {
        error: 'Article has no publisher URL',
        retryable: false,
        permanent: true,
      },
    };
  }
  const auth = row.feed_id
    ? readSchemaTolerantFeedPublisherAuth(getDb(), row.feed_id, targetUrl)
    : { options: undefined, hasSensitiveHeaders: false };
  const proxyBaseUrl =
    row.feed_use_proxy && !auth.hasSensitiveHeaders
      ? getConfiguredProxyBaseUrl()
      : undefined;
  const cssSelector = row.feed_css_selector?.trim() || undefined;
  const removeSelector = row.feed_remove_selector?.trim() || undefined;
  const invokeFetch = () =>
    auth.options
      ? archiveModule.fetchPublisherArticle(
          targetUrl,
          proxyBaseUrl,
          cssSelector,
          {
            ...auth.options,
            ...(removeSelector ? { removeSelector } : {}),
          },
        )
      : removeSelector
        ? archiveModule.fetchPublisherArticle(
            targetUrl,
            proxyBaseUrl,
            cssSelector,
            removeSelector,
          )
        : archiveModule.fetchPublisherArticle(
            targetUrl,
            proxyBaseUrl,
            cssSelector,
          );

  try {
    let value: PublisherArticleResult | null = null;
    let capturedFailure: PublisherFetchFailure | null = null;
    let captureFn:
      typeof archiveModule.capturePublisherFetchFailure | undefined;
    try {
      if (typeof archiveModule.capturePublisherFetchFailure === 'function') {
        captureFn = archiveModule.capturePublisherFetchFailure;
      }
    } catch {
      captureFn = undefined;
    }

    if (captureFn) {
      let invokedCallback = false;
      const captured = await captureFn(() => {
        invokedCallback = true;
        return invokeFetch();
      });
      if (invokedCallback && captured && typeof captured === 'object') {
        value = captured.value;
        capturedFailure = captured.failure ?? null;
      } else if (!invokedCallback) {
        value = await invokeFetch();
      }
    } else {
      value = await invokeFetch();
    }

    if (value && hasStoredArticleBody(value.content)) {
      return { extracted: value, failure: null };
    }
    if (value && !value.content?.trim()) {
      const retryable = Boolean(value.retryable ?? capturedFailure?.retryable);
      const httpStatus = value.httpStatus ?? capturedFailure?.httpStatus;
      const retryAt = value.retryAt ?? capturedFailure?.retryAt;
      const ssrfBlocked = value.ssrfBlocked ?? capturedFailure?.ssrfBlocked;
      return {
        extracted: null,
        failure: {
          error:
            value.error ||
            capturedFailure?.error ||
            'Failed to extract full text from publisher',
          retryable,
          permanent: !retryable,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(retryAt !== undefined ? { retryAt } : {}),
          ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
        },
      };
    }

    return { extracted: null, failure: capturedFailure };
  } catch (err) {
    return {
      extracted: null,
      failure: normalizeThrownPublisherFailure(err),
    };
  }
}

export async function fetchArticlePublisherContent(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & { feed_id?: string | null; feed_remove_selector?: string | null },
): Promise<{
  title: string;
  content: string;
  imageUrl?: string;
  selectorMatched?: boolean;
  removedSelectorMatched?: boolean;
} | null> {
  const { extracted } = await fetchArticlePublisherWithDiagnostics(row);
  return extracted && hasStoredArticleBody(extracted.content)
    ? extracted
    : null;
}

export async function fetchArticlePublisherOutcome(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & { feed_id?: string | null; feed_remove_selector?: string | null },
): Promise<{
  extracted: PublisherArticleResult | null;
  failure: PublisherFetchFailure | null;
}> {
  return fetchArticlePublisherWithDiagnostics(row);
}

export function broadcastArticleUpdated(payload: {
  articleId: string;
  feedId?: string | null;
  status: 'upgraded' | 'unchanged' | 'failed';
  upgraded: boolean;
  content?: string;
  imageUrl?: string;
  bodyOrigin?: string;
  error?: string;
  retryable?: boolean;
}): void {
  const { content, ...rest } = payload;
  const boundedPayload =
    typeof content === 'string' &&
    content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
      ? { ...rest, content }
      : rest;
  broadcast('article_updated', boundedPayload);
}

export function updateArticleExtractedContent(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    now?: number;
    clearJev?: boolean;
    deleteQueuedJevJobs?: boolean;
    expectedContent?: string | null;
    markReadyAiStale?: boolean;
  },
  db = getDb(),
): boolean {
  const commitNow = options.now ?? Date.now();
  const hasExpectedContent = 'expectedContent' in options;
  const hasBodyOrigin =
    getTableColumnNames(db, 'articles').has('body_origin') ||
    hasArticleBodyOriginColumn(db);
  const bodyOriginAssignment = hasBodyOrigin
    ? "body_origin = 'crawled',\n                "
    : '';
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const params = hasExpectedContent
    ? [
        options.content,
        options.imageUrl || null,
        commitNow,
        articleId,
        options.expectedContent ?? null,
      ]
    : [options.content, options.imageUrl || null, commitNow, articleId];

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                ${bodyOriginAssignment}image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET content = ?,
                ${bodyOriginAssignment}image_url = COALESCE(NULLIF(image_url, ''), ?),
                updated_at = ?
            ${whereClause}
          `,
    )
    .run(...params);

  if (!update.changes) return false;

  if (options.deleteQueuedJevJobs || options.clearJev) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status != 'processing'
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') = ?
      `,
    ).run(articleId);
  }

  if (options.markReadyAiStale) {
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_error = '',
            processed_at = NULL
        WHERE article_id = ?
          AND analysis_status = 'ready'
      `,
    ).run(articleId);
  }

  return true;
}

function isStoredGarbageText(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    return (
      typeof archiveModule.isGarbageContent === 'function' &&
      archiveModule.isGarbageContent(value)
    );
  } catch {
    return false;
  }
}

export function getStoredPlainTextLength(
  content: string | null | undefined,
  summary: string | null | undefined,
): number {
  const contentLength = isStoredGarbageText(content)
    ? 0
    : stripHtml(content || '').length;
  const summaryLength = isStoredGarbageText(summary)
    ? 0
    : stripHtml(summary || '').length;
  return Math.max(contentLength, summaryLength);
}

export function applyArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    nextTitle?: string | null;
    imageUrl?: string | null;
    archiveUrl?: string | null;
    /** Allow replacing longer bloated content when CSS selector matched or user requested forced refresh. */
    force?: boolean;
    /** Allow queued selector backfill crawls to replace longer noisy stored HTML on unsaved articles. */
    forceOverwrite?: boolean;
    selectorMatched?: boolean;
    removedSelectorMatched?: boolean;
    source?: ArticleContentUpgradeSource;
    interactive?: boolean;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    expectedCurrentContent?: string | null;
    expectedContent?: string | null;
    allowFootnoteIdRepair?: boolean;
    allowFootnoteIdRestore?: boolean;
    /** Whether to emit SSE `article_updated` on upgrade/unchanged. */
    broadcast?: boolean;
    now?: number;
  },
): ContentUpgradeOutcome {
  const db = getDb();
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();
  const rawSource =
    options.source ?? (options.interactive ? 'app_open' : 'background_crawl');
  const normalizedSource =
    rawSource === 'crawl' ? 'background_crawl' : rawSource;
  const interactive =
    options.interactive ?? normalizedSource !== 'background_crawl';
  const settleCrawl = options.settleCrawl ?? false;
  const recordCrawlIfMissing = options.recordCrawlIfMissing ?? interactive;
  const allowFootnoteRepair =
    options.allowFootnoteIdRepair ??
    options.allowFootnoteIdRestore ??
    interactive;
  const selectorMatched = Boolean(options.selectorMatched);
  const removedSelectorMatched = Boolean(options.removedSelectorMatched);
  const hasExpectedContent =
    'expectedCurrentContent' in options || 'expectedContent' in options;
  const expectedContentValue =
    'expectedCurrentContent' in options
      ? options.expectedCurrentContent
      : options.expectedContent;

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      if (!fresh) {
        return {
          outcome: {
            status: 'skipped',
            upgraded: false,
            bodyReplaced: false,
            reason: 'article_not_found',
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          shouldRefreshRanking: false,
          feedId: '',
        };
      }

      if (
        hasExpectedContent &&
        (fresh.content ?? null) !== (expectedContentValue ?? null)
      ) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            bodyReplaced: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          shouldRefreshRanking: false,
          feedId: fresh.feed_id,
        };
      }

      const freshSkip = getCrawlSkipOutcome(fresh, {
        interactive,
        force: options.force,
        forceOverwrite: options.forceOverwrite,
      });
      if (freshSkip) {
        return {
          outcome: {
            ...freshSkip,
            bodyReplaced: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          shouldRefreshRanking: false,
          feedId: fresh.feed_id,
        };
      }

      const baseUrl = getArticlePublisherTargetUrl(fresh) || undefined;
      const archiveBaseUrl = options.archiveUrl?.trim() || undefined;
      const sanitizeBaseUrl = archiveBaseUrl || baseUrl;
      const alternateSameDocUrl =
        archiveBaseUrl && baseUrl ? baseUrl : undefined;
      const sanitizedContent = sanitizeHtml(
        options.content || '',
        sanitizeBaseUrl,
        alternateSameDocUrl,
      );
      const extractedPlainLength = stripHtml(sanitizedContent).length;
      const summaryPlainLength = isStoredGarbageText(fresh.summary)
        ? 0
        : stripHtml(fresh.summary || '').length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const hasCssSelector = Boolean(fresh.feed_css_selector?.trim());
      const contentChanged = sanitizedContent !== (fresh.content || '');
      const addsRichMediaBody =
        !extractedPlainLength &&
        !previousLength &&
        hasStoredArticleBody(sanitizedContent) &&
        !hasStoredArticleBody(fresh.content) &&
        !hasStoredArticleBody(fresh.summary);
      const allowShorterUpgrade =
        contentChanged &&
        !isStoredGarbageText(sanitizedContent) &&
        extractedPlainLength > 0 &&
        (Boolean(options.forceOverwrite) ||
          removedSelectorMatched ||
          (selectorMatched && (Boolean(options.force) || hasCssSelector)) ||
          (Boolean(options.force) &&
            extractedPlainLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
            (!summaryPlainLength ||
              extractedPlainLength > summaryPlainLength)));
      const textUpgraded =
        (extractedPlainLength > previousLength && extractedPlainLength > 0) ||
        addsRichMediaBody ||
        allowShorterUpgrade;
      const restoresMissingIds =
        !textUpgraded &&
        Boolean(allowFootnoteRepair) &&
        extractedPlainLength > 0 &&
        (restoresUserContentIds(
          sanitizedContent,
          fresh.content,
          previousLength,
        ) ||
          (extractedPlainLength === previousLength &&
            stripHtml(sanitizedContent) === stripHtml(fresh.content || '') &&
            countUserContentIds(sanitizedContent) >
              countUserContentIds(fresh.content)));

      if (!textUpgraded && !restoresMissingIds) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            bodyReplaced: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
            ...(selectorMatched ? { selectorMatched: true } : {}),
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          shouldRefreshRanking: false,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      // Footnote-ID-only markup repair: update sanitized HTML and settle crawl
      // without invalidating scores or re-queuing AI/Jev work.
      if (!textUpgraded && restoresMissingIds) {
        const updated = updateArticleExtractedContent(
          articleId,
          {
            content: sanitizedContent,
            imageUrl: options.imageUrl,
            now: commitNow,
            deleteQueuedJevJobs: Boolean(fresh.hidden),
            ...(hasExpectedContent
              ? { expectedContent: expectedContentValue ?? null }
              : {}),
          },
          db,
        );
        if (!updated) {
          return {
            outcome: {
              status: 'conflict',
              upgraded: false,
              bodyReplaced: false,
              queuedWork: false,
            } satisfies ContentUpgradeOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            shouldRefreshRanking: false,
            feedId: fresh.feed_id,
          };
        }

        if (settleCrawl) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            cssSelector: fresh.feed_css_selector,
            useProxy: fresh.feed_use_proxy,
            recordIfMissing: recordCrawlIfMissing,
            result: {
              upgraded: true,
              bodyReplaced: false,
              status: 'upgraded',
              source: normalizedSource,
              ...(selectorMatched ? { selectorMatched: true } : {}),
            },
            now: commitNow,
          });
        }

        return {
          outcome: {
            status: 'upgraded',
            upgraded: true,
            bodyReplaced: false,
            content: sanitizedContent,
            imageUrl: nextImageUrl,
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
            ...(selectorMatched ? { selectorMatched: true } : {}),
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          shouldRefreshRanking: false,
          feedId: fresh.feed_id,
        };
      }

      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const effectiveNextTitle = options.nextTitle ?? fresh.title;
      const promptChanged = !areArticlePromptInputsEquivalent(
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: fresh.content,
        },
        {
          title: effectiveNextTitle,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: sanitizedContent,
        },
      );
      const rankingExcerptChanged = !areRankingExcerptsEquivalent(
        fresh.content,
        sanitizedContent,
      );
      const keepReadyAi =
        fresh.ai_analysis_status === 'ready' && !promptChanged;
      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        sanitizedContent,
      );
      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const skipOrdinaryReadArchive = !interactive && isRead && !isSaved;
      const candidateQueueAi =
        !skipOrdinaryReadArchive && queueAi && hasAnalysisText && !keepReadyAi;
      const shouldClearJev =
        !isRead && isVisible && (rankingExcerptChanged || candidateQueueAi);

      const updated = updateArticleExtractedContent(
        articleId,
        {
          content: sanitizedContent,
          imageUrl: options.imageUrl,
          now: commitNow,
          clearJev: shouldClearJev,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale: promptChanged && (!fresh.hidden || isSaved),
          ...(hasExpectedContent
            ? { expectedContent: expectedContentValue ?? null }
            : {}),
        },
        db,
      );
      if (!updated) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            bodyReplaced: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          shouldRefreshRanking: false,
          feedId: fresh.feed_id,
        };
      }

      if (settleCrawl) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          cssSelector: fresh.feed_css_selector,
          useProxy: fresh.feed_use_proxy,
          recordIfMissing: recordCrawlIfMissing,
          result: {
            upgraded: true,
            bodyReplaced: true,
            status: 'upgraded',
            source: normalizedSource,
            ...(selectorMatched ? { selectorMatched: true } : {}),
          },
          now: commitNow,
        });
      }

      if (
        !interactive &&
        isVisible &&
        !isRead &&
        !isSaved &&
        !fresh.thumbs_up
      ) {
        applyPreferenceModelToArticle(articleId);
        const refreshed = db
          .prepare(
            'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
          )
          .get(articleId) as
          { hidden: number; rejected: number; thumbs_down: number } | undefined;
        isVisible =
          Boolean(refreshed) &&
          !refreshed?.hidden &&
          !refreshed?.rejected &&
          !refreshed?.thumbs_down;
        if (!isVisible) {
          db.prepare(
            `DELETE FROM jobs
             WHERE type = 'jev_process'
               AND status != 'processing'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.articleId') = ?`,
          ).run(articleId);
          settlePendingAiMetadataAsSkipped(articleId, commitNow, db);
        }
      }

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      const aiEligible =
        interactive || isSaved
          ? isArticleEligibleForInteractiveAi(articleId, db)
          : isVisible && !isRead;
      const shouldQueueAi = aiEligible && candidateQueueAi;
      if (shouldQueueAi) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending',
               analysis_error = '',
               processed_at = NULL
           WHERE article_id = ?
             AND analysis_status IN ('failed', 'skipped')`,
        ).run(articleId);
      }

      const shouldRefreshRanking =
        !isRead && isVisible && (rankingExcerptChanged || shouldQueueAi);
      if (shouldRefreshRanking) {
        markArticleForRankingRefresh(articleId, undefined, commitNow);
      }

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          bodyReplaced: true,
          content: sanitizedContent,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          queuedWork: false,
          ...(selectorMatched ? { selectorMatched: true } : {}),
        } satisfies ContentUpgradeOutcome,
        shouldQueueAi,
        shouldQueueJev: !interactive && shouldRefreshRanking && !shouldQueueAi,
        shouldRefreshRanking,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    let queuedJob = txResult.shouldRefreshRanking;
    if (txResult.shouldQueueAi) {
      queuedJob =
        Boolean(
          enqueueAiProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
            ...(interactive ? { interactive: true } : {}),
          }),
        ) || queuedJob;
    } else if (txResult.shouldQueueJev) {
      queuedJob =
        Boolean(
          enqueueJevProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
          }),
        ) || queuedJob;
    }
    if (options.broadcast) {
      broadcastArticleUpdated({
        articleId,
        feedId: txResult.feedId,
        status: 'upgraded',
        upgraded: true,
        ...(txResult.outcome.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
          ? { content: txResult.outcome.content }
          : {}),
        ...(txResult.outcome.imageUrl
          ? { imageUrl: txResult.outcome.imageUrl }
          : {}),
        bodyOrigin: 'crawled',
      });
    }
    return {
      ...txResult.outcome,
      queuedWork: queuedJob,
    };
  }

  return txResult.outcome;
}

export function commitArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    nextTitle?: string | null;
    imageUrl?: string | null;
    archiveUrl?: string | null;
    force?: boolean;
    interactive?: boolean;
    source?: ArticleContentUpgradeSource;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    expectedContent?: string | null;
    allowFootnoteIdRestore?: boolean;
    broadcast?: boolean;
    now?: number;
  },
): CommitArticleContentUpgradeOutcome {
  return applyArticleContentUpgrade(articleId, options);
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    /** Allow replacing longer bloated content when CSS selector matched or user requested forced refresh. */
    force?: boolean;
    /** Allow queued selector backfill crawls to replace longer noisy stored HTML on unsaved articles. */
    forceOverwrite?: boolean;
    /** Whether to emit SSE `article_updated` on upgrade/unchanged (defaults to true). */
    broadcast?: boolean;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    source?: ArticleContentUpgradeSource;
    now?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const commitNow = options.now ?? Date.now();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options);
  if (initialSkip || !initial) {
    if (initial) {
      queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
      if (options.broadcast !== false) {
        broadcastArticleUpdated({
          articleId,
          feedId: initial.feed_id,
          status: 'unchanged',
          upgraded: false,
        });
      }
    }
    return (
      initialSkip ?? {
        status: 'skipped',
        upgraded: false,
        reason: 'article_not_found',
      }
    );
  }

  if (!getArticlePublisherTargetUrl(initial)) {
    return {
      status: 'failed',
      upgraded: false,
      error: 'Article has no publisher URL',
      retryable: false,
    };
  }

  const { extracted, failure } =
    await fetchArticlePublisherWithDiagnostics(initial);
  if (!extracted || !hasStoredArticleBody(extracted.content)) {
    const retryable = Boolean(extracted?.retryable ?? failure?.retryable);
    const retryAt = extracted?.retryAt ?? failure?.retryAt;
    const httpStatus = extracted?.httpStatus ?? failure?.httpStatus;
    const ssrfBlocked = extracted?.ssrfBlocked ?? failure?.ssrfBlocked;
    return {
      status: 'failed',
      upgraded: false,
      error:
        extracted?.error ||
        failure?.error ||
        'Failed to extract full text from publisher',
      retryable,
      ...(retryAt !== undefined ? { retryAt } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
    };
  }

  const selectorMatched = Boolean(extracted.selectorMatched);
  const shouldBroadcast = options.broadcast !== false;
  const committed = applyArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    force: Boolean(options.force),
    forceOverwrite: Boolean(options.forceOverwrite),
    selectorMatched,
    removedSelectorMatched: Boolean(extracted.removedSelectorMatched),
    interactive: options.interactive,
    source:
      options.source ?? (options.interactive ? 'app_open' : 'background_crawl'),
    settleCrawl: Boolean(options.settleCrawl),
    recordCrawlIfMissing:
      options.recordCrawlIfMissing ?? Boolean(options.interactive),
    allowFootnoteIdRepair: Boolean(options.interactive),
    broadcast: shouldBroadcast,
    now: commitNow,
  });

  if (committed.status === 'upgraded') {
    return {
      status: 'upgraded',
      upgraded: true,
      content: committed.content,
      imageUrl: committed.imageUrl,
      extractedLength: committed.extractedLength,
      previousLength: committed.previousLength,
      ...(selectorMatched ? { selectorMatched: true } : {}),
    };
  }

  if (committed.status === 'unchanged') {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    if (shouldBroadcast) {
      broadcastArticleUpdated({
        articleId,
        feedId: initial.feed_id,
        status: 'unchanged',
        upgraded: false,
        content: committed.content,
        ...(committed.imageUrl ? { imageUrl: committed.imageUrl } : {}),
      });
    }
    return {
      status: 'unchanged',
      upgraded: false,
      content: committed.content,
      imageUrl: committed.imageUrl,
      extractedLength: committed.extractedLength,
      previousLength: committed.previousLength,
      ...(selectorMatched ? { selectorMatched: true } : {}),
    };
  }

  queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
  if (shouldBroadcast) {
    broadcastArticleUpdated({
      articleId,
      feedId: initial.feed_id,
      status: 'unchanged',
      upgraded: false,
    });
  }
  return {
    status: 'skipped',
    upgraded: false,
    reason: committed.status === 'skipped' ? committed.reason : 'conflict',
  };
}
