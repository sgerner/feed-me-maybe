import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { decrypt } from '#lib/server/ai/crypto.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  fetchPublisherArticle,
  type PublisherArticleRequestOptions,
  type PublisherArticleResult,
  type PublisherFetchFailure,
} from '#lib/server/archive.ts';
import {
  isCloudflareChallenge,
  isGarbageContent,
} from '#lib/server/article-content-guards.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isSameHttpOrigin } from '#lib/server/feed-auth.ts';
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

export const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export type ContentUpgradeSource =
  'background_crawl' | 'app_open' | 'manual' | 'archive';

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
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: false;
    }
  | {
      status: 'conflict';
      upgraded: false;
      queuedWork: false;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
      queuedWork: false;
    };

export type ArticleCrawlOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork?: boolean;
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

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  title: string;
  author: string | null;
  categories: string | null;
  summary: string | null;
  content: string | null;
  body_origin?: string | null;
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

const RICH_MEDIA_BODY_TAG_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const MULTI_BLOCK_ARTICLE_HTML_RE =
  /<(?:h[1-6]|ul|ol|pre|blockquote|table|figure)\b|<p\b[\s\S]*?<\/p>[\s\S]*?<p\b/i;
const bodyOriginColumnCache = new WeakMap<
  object,
  { schemaVersion: number; supported: boolean }
>();
const feedColumnsCache = new WeakMap<
  object,
  { schemaVersion: number; cols: Set<string> }
>();

export function hasNonEmptyArticleBody(content: unknown): boolean {
  const raw = typeof content === 'string' ? content : '';
  if (!raw.trim()) return false;
  if (stripHtml(raw).length > 0) {
    return !isGarbageContent(raw);
  }
  return RICH_MEDIA_BODY_TAG_RE.test(raw) && !isCloudflareChallenge(raw);
}

export function hasArticleBodyOriginColumn(db = getDb()): boolean {
  const schemaVersion = Number(
    db.pragma('schema_version', { simple: true }) ?? 0,
  );
  const cached = bodyOriginColumnCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) {
    return cached.supported;
  }
  const columns = db.pragma('table_info(articles)') as Array<{ name?: string }>;
  const supported = columns.some((col) => col.name === 'body_origin');
  bodyOriginColumnCache.set(db, { schemaVersion, supported });
  return supported;
}

function getCachedFeedColumnNames(db = getDb()): Set<string> {
  const schemaVersion = Number(
    db.pragma('schema_version', { simple: true }) ?? 0,
  );
  const cached = feedColumnsCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) {
    return cached.cols;
  }
  const cols = getTableColumnNames(db, 'feeds');
  feedColumnsCache.set(db, { schemaVersion, cols });
  return cols;
}

/**
 * Determine whether an article already stores non-garbage full article text,
 * coordinating with `body_origin` provenance (`'empty'`, `'summary'`, `'full'`,
 * `'crawled'`, plus legacy `'extracted'` / `'feed*'`) when present and falling
 * back to rich-media / ellipsis-teaser / plain-text length inference when absent.
 */
export function hasStoredFullArticleText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
}): boolean {
  const rawContent = typeof article.content === 'string' ? article.content : '';
  if (!hasNonEmptyArticleBody(rawContent)) {
    return false;
  }

  const origin =
    typeof article.body_origin === 'string' ? article.body_origin.trim() : '';
  if (
    origin === 'empty' ||
    origin === 'summary' ||
    origin === 'feed_summary' ||
    origin === 'feed_excerpt'
  ) {
    return false;
  }
  const contentText = stripHtml(rawContent);
  const rawSummary = typeof article.summary === 'string' ? article.summary : '';
  const summaryText = stripHtml(rawSummary);
  const hasMedia = RICH_MEDIA_BODY_TAG_RE.test(rawContent);

  if (origin === 'full' || origin === 'feed' || origin === 'feed_full') {
    return true;
  }
  if (origin === 'crawled' || origin === 'extracted') {
    if (
      summaryText.length > 0 &&
      contentText.length <= summaryText.length &&
      !hasMedia &&
      !MULTI_BLOCK_ARTICLE_HTML_RE.test(rawContent)
    ) {
      return false;
    }
    return true;
  }

  if (hasMedia && contentText.length >= summaryText.length) {
    return true;
  }
  if (!contentText || contentText.length <= summaryText.length) {
    return false;
  }
  if (!hasMedia && !MULTI_BLOCK_ARTICLE_HTML_RE.test(rawContent)) {
    if (
      contentText.length >= 480 &&
      contentText.length < 1200 &&
      /(?:\.\.\.|…)+$/u.test(contentText)
    ) {
      return false;
    }
    if (summaryText.length >= 480 && contentText.length <= 1200) {
      const summaryPrefix = summaryText
        .replace(/(?:\.\.\.|…)+$/u, '')
        .trimEnd();
      if (
        summaryPrefix.length >= 470 &&
        contentText.startsWith(summaryPrefix)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Determine whether automatic reader extraction (`mode=app`) should fetch from
 * the publisher based on stored text, saved-snapshot protection, `body_origin`
 * provenance, and custom feed `css_selector` overrides.
 */
export function shouldExtractArticleFullText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
  saved?: unknown;
  feed_css_selector?: unknown;
}): boolean {
  if (article.saved && hasNonEmptyArticleBody(article.content)) {
    return false;
  }

  const cssSelector =
    typeof article.feed_css_selector === 'string'
      ? article.feed_css_selector.trim()
      : '';
  const origin =
    typeof article.body_origin === 'string' ? article.body_origin.trim() : '';
  if (origin === 'crawled' || origin === 'extracted') {
    return false;
  }
  if (origin === 'full' || origin === 'feed' || origin === 'feed_full') {
    return Boolean(cssSelector);
  }
  if (
    origin === 'empty' ||
    origin === 'summary' ||
    origin === 'feed_summary' ||
    origin === 'feed_excerpt'
  ) {
    return true;
  }

  if (hasStoredFullArticleText(article)) {
    return Boolean(cssSelector);
  }
  return true;
}

/**
 * Return the `'ready'` AI summary to display in the reader UI.
 * Per #266, stale-marked `'ready'` rows (`processed_at IS NULL`) remain visible
 * as the last-good summary until replacement `ai_process` analysis succeeds.
 */
export function readReaderVisibleAiSummary(
  articleId: string,
  db = getDb(),
): string | null {
  const row = db
    .prepare(
      `SELECT am.summary
       FROM article_ai_metadata am
       WHERE am.article_id = ?
         AND am.analysis_status = 'ready'`,
    )
    .get(articleId) as { summary: string | null } | undefined;
  return row?.summary || null;
}

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  const bodyOriginExpr = hasArticleBodyOriginColumn(db)
    ? 'a.body_origin'
    : "'' AS body_origin";
  const feedCols = getCachedFeedColumnNames(db);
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
        SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
               a.categories, a.summary, a.content,
               ${bodyOriginExpr},
               a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
               a.thumbs_up, a.cleared_at,
               f.url AS feed_url,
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
    protectSaved?: boolean;
  } = {},
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  const protectSaved = options.protectSaved ?? true;
  if (
    protectSaved &&
    !options.force &&
    row.saved &&
    (Boolean(options.forceOverwrite) || hasNonEmptyArticleBody(row.content))
  ) {
    return { status: 'skipped', upgraded: false, reason: 'article_saved' };
  }
  if (!options.interactive) {
    if (
      !row.feed_enabled ||
      (!row.feed_fetch_full_text && !options.forceOverwrite)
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
  try {
    const value = auth.options
      ? await fetchPublisherArticle(targetUrl, proxyBaseUrl, cssSelector, {
          ...auth.options,
          ...(removeSelector ? { removeSelector } : {}),
        })
      : removeSelector
        ? await fetchPublisherArticle(
            targetUrl,
            proxyBaseUrl,
            cssSelector,
            removeSelector,
          )
        : await fetchPublisherArticle(targetUrl, proxyBaseUrl, cssSelector);
    if (value && !value.content?.trim()) {
      const retryable = Boolean(value.retryable);
      return {
        extracted: null,
        failure: {
          error: value.error || 'Failed to extract full text from publisher',
          retryable,
          permanent: !retryable,
          ...(value.httpStatus !== undefined
            ? { httpStatus: value.httpStatus }
            : {}),
          ...(value.retryAt !== undefined ? { retryAt: value.retryAt } : {}),
          ...(value.ssrfBlocked ? { ssrfBlocked: true } : {}),
        },
      };
    }
    return { extracted: value, failure: null };
  } catch (err) {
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
      typeof (err as { retryAt?: unknown })?.retryAt === 'number'
        ? (err as { retryAt: number }).retryAt
        : undefined;
    const ssrfBlocked =
      Boolean((err as { ssrfBlocked?: unknown })?.ssrfBlocked) ||
      (err instanceof SafeFetchError &&
        (err.code === 'private_network' ||
          err.code === 'invalid_url' ||
          err.code === 'unsafe_redirect'));
    return {
      extracted: null,
      failure: {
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
      },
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
  return extracted?.content?.trim() ? extracted : null;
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
    title?: string | null;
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
  const nextTitle =
    typeof options.title === 'string' && options.title.trim()
      ? options.title.trim()
      : null;
  const titleSetClause =
    nextTitle !== null ? 'title = ?,\n                ' : '';
  const bodyOriginSetClause = hasArticleBodyOriginColumn(db)
    ? "body_origin = 'crawled',\n                "
    : '';
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const baseParams: Array<string | number | null> = [
    ...(nextTitle !== null ? [nextTitle] : []),
    options.content,
    options.imageUrl || null,
    commitNow,
    articleId,
    ...(hasExpectedContent ? [options.expectedContent ?? null] : []),
  ];

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET ${titleSetClause}content = ?,
                ${bodyOriginSetClause}image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET ${titleSetClause}content = ?,
                ${bodyOriginSetClause}image_url = COALESCE(NULLIF(image_url, ''), ?),
                updated_at = ?
            ${whereClause}
          `,
    )
    .run(...baseParams);

  if (!update.changes) return false;

  if (options.deleteQueuedJevJobs) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status != 'processing'
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') = ?
      `,
    ).run(articleId);
  } else if (options.clearJev) {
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

function getStoredPlainTextLength(
  content: string | null | undefined,
  summary: string | null | undefined,
): number {
  return Math.max(
    stripHtml(content || '').length,
    stripHtml(summary || '').length,
  );
}

export function applyArticleContentUpgrade(
  articleId: string,
  options: {
    title?: string | null;
    content: string;
    imageUrl?: string | null;
    archiveUrl?: string | null;
    source: ContentUpgradeSource;
    expectedCurrentContent?: string | null;
    allowFootnoteIdRepair?: boolean;
    selectorMatched?: boolean;
    removedSelectorMatched?: boolean;
    force?: boolean;
    forceOverwrite?: boolean;
    settleCrawlJob?: boolean;
    now?: number;
  },
): ContentUpgradeOutcome {
  const db = getDb();
  const commitNow = options.now ?? Date.now();
  const queueAi = isAiProcessingConfigured();
  const interactive = options.source !== 'background_crawl';
  const protectSaved =
    options.source === 'background_crawl' || options.source === 'app_open';
  const shouldSettleJob = interactive && options.settleCrawlJob !== false;
  const selectorMatched = Boolean(options.selectorMatched);
  const removedSelectorMatched = Boolean(options.removedSelectorMatched);

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      if (!fresh) {
        return {
          outcome: {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: '',
        };
      }

      if (
        options.expectedCurrentContent !== undefined &&
        (fresh.content ?? null) !== (options.expectedCurrentContent ?? null)
      ) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const freshSkip = getCrawlSkipOutcome(fresh, {
        interactive,
        force: options.force,
        forceOverwrite: options.forceOverwrite,
        protectSaved,
      });
      if (freshSkip) {
        return {
          outcome: {
            ...freshSkip,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const baseUrl = getArticlePublisherTargetUrl(fresh) || '';
      const archiveBaseUrl = options.archiveUrl?.trim() || '';
      const sanitizedContent = sanitizeHtml(
        options.content || '',
        archiveBaseUrl || baseUrl,
        archiveBaseUrl ? baseUrl || undefined : undefined,
      );
      const extractedPlainText = stripHtml(sanitizedContent);
      const extractedPlainLength = extractedPlainText.length;
      const freshContentPlainText = stripHtml(fresh.content || '');
      const freshSummaryPlainLength = stripHtml(fresh.summary || '').length;
      const previousLength = Math.max(
        freshContentPlainText.length,
        freshSummaryPlainLength,
      );
      const hasCssSelector = Boolean(fresh.feed_css_selector?.trim());
      const hasRemoveSelector = Boolean(fresh.feed_remove_selector?.trim());
      const contentChanged = sanitizedContent !== (fresh.content || '');
      const plainTextChanged = extractedPlainText !== freshContentPlainText;
      const minForcedLength =
        options.source === 'manual' ? MIN_CSS_SELECTOR_TEXT_LENGTH : 1;
      const allowShorterReplacement =
        extractedPlainLength > 0 &&
        ((Boolean(options.forceOverwrite) && contentChanged) ||
          (removedSelectorMatched &&
            (options.source === 'manual'
              ? Boolean(options.force) || plainTextChanged
              : contentChanged)) ||
          (selectorMatched &&
            (plainTextChanged ||
              (contentChanged &&
                (Boolean(options.force) || hasCssSelector)))) ||
          ((Boolean(options.force) ||
            (options.source === 'manual' && hasRemoveSelector)) &&
            extractedPlainLength >= minForcedLength &&
            extractedPlainLength > freshSummaryPlainLength &&
            (options.source === 'manual' ? plainTextChanged : contentChanged)));
      const textUpgraded =
        extractedPlainLength > previousLength || allowShorterReplacement;
      const restoresMissingIds =
        Boolean(options.allowFootnoteIdRepair) &&
        (restoresUserContentIds(
          sanitizedContent,
          fresh.content,
          previousLength,
        ) ||
          (extractedPlainLength === previousLength &&
            previousLength > 0 &&
            extractedPlainText === freshContentPlainText &&
            countUserContentIds(sanitizedContent) >
              countUserContentIds(fresh.content)));

      if (!textUpgraded && !restoresMissingIds) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';
      const expectedContentToMatch =
        options.expectedCurrentContent !== undefined
          ? options.expectedCurrentContent
          : fresh.content;

      if (!textUpgraded && restoresMissingIds) {
        const repaired = updateArticleExtractedContent(
          articleId,
          {
            title: options.title,
            content: sanitizedContent,
            imageUrl: options.imageUrl,
            now: commitNow,
            expectedContent: expectedContentToMatch,
          },
          db,
        );
        if (!repaired) {
          return {
            outcome: {
              status: 'conflict',
              upgraded: false,
              queuedWork: false,
            } satisfies ContentUpgradeOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            hasRankingRefreshMarker: false,
            feedId: fresh.feed_id,
          };
        }

        if (shouldSettleJob) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: true,
            result: {
              upgraded: true,
              status: 'upgraded',
              source: options.source,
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
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const nextTitle =
        typeof options.title === 'string' && options.title.trim()
          ? options.title.trim()
          : fresh.title;
      const promptChanged = !areArticlePromptInputsEquivalent(
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: fresh.content,
        },
        {
          title: nextTitle,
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

      const applied = updateArticleExtractedContent(
        articleId,
        {
          title: options.title,
          content: sanitizedContent,
          imageUrl: options.imageUrl,
          now: commitNow,
          clearJev: shouldClearJev,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale: promptChanged && (!fresh.hidden || isSaved),
          expectedContent: expectedContentToMatch,
        },
        db,
      );
      if (!applied) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      if (shouldSettleJob) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: true,
          result: {
            upgraded: true,
            status: 'upgraded',
            source: options.source,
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
        } satisfies ContentUpgradeOutcome,
        shouldQueueAi,
        shouldQueueJev: shouldRefreshRanking && !interactive && !shouldQueueAi,
        hasRankingRefreshMarker: shouldRefreshRanking,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    let queuedWork = txResult.hasRankingRefreshMarker;
    if (txResult.shouldQueueAi) {
      queuedWork =
        Boolean(
          enqueueAiProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
            ...(interactive ? { interactive: true } : {}),
          }),
        ) || queuedWork;
    } else if (txResult.shouldQueueJev) {
      queuedWork =
        Boolean(
          enqueueJevProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
          }),
        ) || queuedWork;
    }
    return {
      ...txResult.outcome,
      queuedWork,
    };
  }

  return txResult.outcome;
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    source?: Extract<ContentUpgradeSource, 'background_crawl' | 'app_open'>;
    /** Allow replacing longer bloated content when CSS selector matched or user requested forced refresh. */
    force?: boolean;
    /** Allow queued selector backfill crawls to replace longer noisy stored HTML on unsaved articles. */
    forceOverwrite?: boolean;
    /** Whether to emit SSE `article_updated` on upgrade/unchanged (defaults to true). */
    broadcast?: boolean;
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
  if (!extracted || !extracted.content?.trim()) {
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
  const source: ContentUpgradeSource =
    options.source ?? (options.interactive ? 'app_open' : 'background_crawl');
  const upgraded = applyArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    source,
    allowFootnoteIdRepair: Boolean(options.interactive),
    selectorMatched,
    removedSelectorMatched: Boolean(extracted.removedSelectorMatched),
    force: options.force,
    forceOverwrite: options.forceOverwrite,
    settleCrawlJob: false,
    now: commitNow,
  });

  if (upgraded.status === 'skipped') {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    if (options.broadcast !== false) {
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
      reason: upgraded.reason,
    };
  }

  if (upgraded.status === 'conflict') {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    const fallbackContent = initial.content || '';
    const fallbackImageUrl = initial.image_url || '';
    if (options.broadcast !== false) {
      broadcastArticleUpdated({
        articleId,
        feedId: initial.feed_id,
        status: 'unchanged',
        upgraded: false,
        ...(fallbackContent.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
          ? { content: fallbackContent }
          : {}),
        ...(fallbackImageUrl ? { imageUrl: fallbackImageUrl } : {}),
      });
    }
    return {
      status: 'unchanged',
      upgraded: false,
      content: fallbackContent,
      imageUrl: fallbackImageUrl,
      extractedLength: stripHtml(extracted.content).length,
      previousLength: getStoredPlainTextLength(
        initial.content,
        initial.summary,
      ),
      ...(selectorMatched ? { selectorMatched: true } : {}),
    };
  }

  if (upgraded.status === 'unchanged') {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    if (options.broadcast !== false) {
      broadcastArticleUpdated({
        articleId,
        feedId: initial.feed_id,
        status: 'unchanged',
        upgraded: false,
        ...(upgraded.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
          ? { content: upgraded.content }
          : {}),
        ...(upgraded.imageUrl ? { imageUrl: upgraded.imageUrl } : {}),
      });
    }
    return {
      status: 'unchanged',
      upgraded: false,
      content: upgraded.content,
      imageUrl: upgraded.imageUrl,
      extractedLength: upgraded.extractedLength,
      previousLength: upgraded.previousLength,
      ...(selectorMatched ? { selectorMatched: true } : {}),
    };
  }

  if (options.broadcast !== false) {
    broadcastArticleUpdated({
      articleId,
      feedId: initial.feed_id,
      status: 'upgraded',
      upgraded: true,
      ...(upgraded.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
        ? { content: upgraded.content }
        : {}),
      ...(upgraded.imageUrl ? { imageUrl: upgraded.imageUrl } : {}),
      bodyOrigin: 'crawled',
    });
  }

  return {
    status: 'upgraded',
    upgraded: true,
    content: upgraded.content,
    imageUrl: upgraded.imageUrl,
    extractedLength: upgraded.extractedLength,
    previousLength: upgraded.previousLength,
    queuedWork: upgraded.queuedWork,
    ...(selectorMatched ? { selectorMatched: true } : {}),
  };
}
