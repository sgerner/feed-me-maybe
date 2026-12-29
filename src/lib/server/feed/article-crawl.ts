import {
  MIN_CSS_SELECTOR_TEXT_LENGTH,
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import {
  hasSuppressedAutoHide,
  isArticleEligibleForInteractiveAi,
} from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import type {
  PublisherArticleRequestOptions,
  PublisherArticleResult,
  PublisherFetchFailure,
} from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  type DraftFeedPublisherAuthInput,
  hasStoredSensitiveFeedCredentials,
  inspectStoredFeedSecrets,
  isSameHttpOrigin,
  resolveDraftOrStoredFeedPublisherAuth,
} from '#lib/server/feed-auth.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  enqueueAiProcess,
  enqueueJevProcess,
  queueFallbackScoringAfterTerminalCrawl,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { SafeFetchError } from '#lib/server/network.ts';
import { applyUrlRewriteRule } from '#lib/server/feed/url-rewrite.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import {
  estimateReadingTimeMinutes,
  hasArticleReadingTimeColumn,
  readingTimeSelectExpression,
} from '#lib/server/reading-time.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import {
  countUserContentIds,
  restoresUserContentIds,
  sanitizeHtml,
} from '#lib/utils/format.ts';
import crypto from 'node:crypto';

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
      feedId?: string;
      selectorMatched?: boolean;
      promptUnchanged?: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: false;
      feedId?: string;
      selectorMatched?: boolean;
    }
  | {
      status: 'conflict';
      upgraded: false;
      queuedWork: false;
      feedId?: string;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
      queuedWork: false;
      feedId?: string;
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
      promptUnchanged?: boolean;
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
      retryable: boolean;
      retryAt?: number;
      httpStatus?: number;
      ssrfBlocked?: boolean;
      failureReason?:
        PublisherFetchFailure['reason'] | 'credentials_unreadable';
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
  feed_content?: string | null;
  archive_content?: string | null;
  archive_title?: string | null;
  archive_url?: string | null;
  body_origin?: string | null;
  reading_time_minutes?: number | null;
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  thumbs_up: number | null;
  cleared_at: number | null;
  jev_score: number | null;
  feed_enabled: number | null;
  feed_url: string;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  feed_auth_username: string | null;
  feed_auth_password: string | null;
  feed_cookie_header: string | null;
  feed_user_agent: string | null;
  feed_custom_headers?: string | null;
  feed_remove_selector: string | null;
  feed_url_rewrite_rules?: string | null;
  ai_analysis_status: string | null;
  ai_processed_at: number | null;
  ai_summary: string | null;
};

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;
const RICH_MEDIA_BODY_TAG_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const bodyOriginColumnCache = new WeakMap<
  object,
  { schemaVersion: number; supported: boolean }
>();
const feedContentColumnCache = new WeakMap<
  object,
  { schemaVersion: number; supported: boolean }
>();
const archiveColumnsCache = new WeakMap<
  object,
  { schemaVersion: number; supported: boolean }
>();

export function hasNonEmptyArticleBody(content: unknown): boolean {
  const raw = typeof content === 'string' ? content : '';
  if (!raw.trim()) return false;
  if (stripHtml(raw).length > 0) {
    return 'isGarbageContent' in archiveModule &&
      typeof archiveModule.isGarbageContent === 'function'
      ? !archiveModule.isGarbageContent(raw)
      : true;
  }
  return RICH_MEDIA_BODY_TAG_RE.test(raw);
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

export function hasArticleFeedContentColumn(db = getDb()): boolean {
  const schemaVersion = Number(
    db.pragma('schema_version', { simple: true }) ?? 0,
  );
  const cached = feedContentColumnCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) {
    return cached.supported;
  }
  const columns = db.pragma('table_info(articles)') as Array<{ name?: string }>;
  const supported = columns.some((col) => col.name === 'feed_content');
  feedContentColumnCache.set(db, { schemaVersion, supported });
  return supported;
}

export function hasArticleArchiveColumns(db = getDb()): boolean {
  const schemaVersion = Number(
    db.pragma('schema_version', { simple: true }) ?? 0,
  );
  const cached = archiveColumnsCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) {
    return cached.supported;
  }
  const columns = db.pragma('table_info(articles)') as Array<{ name?: string }>;
  const names = new Set(columns.map((col) => col.name));
  const supported =
    names.has('archive_content') &&
    names.has('archive_title') &&
    names.has('archive_url');
  archiveColumnsCache.set(db, { schemaVersion, supported });
  return supported;
}

const PAYWALL_OR_SUBSCRIBER_GATE_RE =
  /\b(?:this (?:article|story|post|content|piece) is (?:only )?(?:available )?(?:for|to) (?:paying |paid )?(?:subscribers|members)|subscribers[- ]only|subscriber[- ]only|subscribe to (?:continue|keep) reading|sign in to (?:continue|keep) reading|log in to (?:continue|keep) reading|create a(?: free)? account to (?:continue|keep) reading|become a (?:paying |paid )?(?:subscriber|member) to (?:read|continue|unlock)|unlock this (?:article|story|post)|to continue reading,? (?:please )?(?:subscribe|sign in|log in)|already a (?:subscriber|member)\?\s*(?:sign|log) in|read the rest of this (?:story|article|post) at|view the full (?:article|story|post) on)\b/i;

const TRAILING_TEASER_TRUNCATION_RE =
  /(?:(?:\.\.\.|…|\[\.\.\.\]|\(…\))|\b(?:read more|continue reading|keep reading|read full (?:article|story))\s*[»›→…]?)\s*$/iu;

export function isLikelyTruncatedOrPaywalledArticleBody(
  content: unknown,
  summary?: unknown,
): boolean {
  const rawContent = typeof content === 'string' ? content.trim() : '';
  if (!rawContent) return true;
  const contentPlain = stripHtml(rawContent).trim();
  if (
    !contentPlain ||
    contentPlain.length < MIN_EXTRACTED_ARTICLE_TEXT_LENGTH
  ) {
    return true;
  }

  const rawSummary = typeof summary === 'string' ? summary.trim() : '';
  const summaryPlain = rawSummary ? stripHtml(rawSummary).trim() : '';
  if (summaryPlain.length > 0 && contentPlain.length <= summaryPlain.length) {
    return true;
  }

  if (
    contentPlain.length < 2500 &&
    PAYWALL_OR_SUBSCRIBER_GATE_RE.test(contentPlain)
  ) {
    return true;
  }

  if (
    contentPlain.length < 1600 &&
    TRAILING_TEASER_TRUNCATION_RE.test(contentPlain)
  ) {
    return true;
  }

  if (contentPlain.length < 1200 && summaryPlain.length >= 40) {
    const summaryPrefix = summaryPlain.replace(/(?:\.\.\.|…)+$/u, '').trimEnd();
    if (
      summaryPrefix.length >= 40 &&
      contentPlain.startsWith(summaryPrefix) &&
      contentPlain.length <= summaryPlain.length + 120
    ) {
      return true;
    }
  }

  return false;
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
  if (!hasNonEmptyArticleBody(article.content)) return false;
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
  });
  return origin === 'full' || origin === 'crawled';
}

export function findVerifiedArchiveCrawl(
  articleId: string,
  db = getDb(),
): { archiveUrl: string | null } | null {
  const row = db
    .prepare(
      `
        SELECT result FROM jobs
        WHERE type = ?
          AND status = 'completed'
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
          AND json_valid(result) = 1
          AND json_extract(result, '$.source') = 'archive'
          AND NOT EXISTS (
            SELECT 1 FROM jobs newer
            WHERE newer.type = jobs.type
              AND newer.status = 'completed'
              AND CASE WHEN json_valid(newer.payload) = 1
                       THEN json_extract(newer.payload, '$.articleId') END = ?
              AND json_valid(newer.result) = 1
              AND json_extract(newer.result, '$.upgraded') = 1
              AND COALESCE(json_extract(newer.result, '$.source'), '') != 'archive'
              AND (
                COALESCE(newer.completed_at, newer.created_at) >
                  COALESCE(jobs.completed_at, jobs.created_at)
                OR (
                  COALESCE(newer.completed_at, newer.created_at) =
                    COALESCE(jobs.completed_at, jobs.created_at)
                  AND newer.rowid > jobs.rowid
                )
              )
          )
        ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId, articleId) as
    { result: string | null } | undefined;
  if (!row?.result) return null;
  try {
    const parsed: unknown = JSON.parse(row.result);
    const record =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const archiveUrl =
      typeof record.archiveUrl === 'string' && record.archiveUrl.trim()
        ? record.archiveUrl.trim()
        : null;
    return { archiveUrl };
  } catch {
    return { archiveUrl: null };
  }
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
  feed_remove_selector?: unknown;
}): boolean {
  if (article.saved && hasStoredFullArticleText(article)) {
    return false;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
  });
  return shouldCrawlArticleBody(
    origin,
    typeof article.feed_css_selector === 'string'
      ? article.feed_css_selector
      : null,
    typeof article.feed_remove_selector === 'string'
      ? article.feed_remove_selector
      : null,
  );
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
  const readingTimeExpr = readingTimeSelectExpression(db, 'a');
  const feedContentExpr = hasArticleFeedContentColumn(db)
    ? 'a.feed_content'
    : "'' AS feed_content";
  const archiveExpr = hasArticleArchiveColumns(db)
    ? 'a.archive_content, a.archive_title, a.archive_url'
    : "'' AS archive_content, '' AS archive_title, '' AS archive_url";
  return db
    .prepare(
      `
        SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
               a.categories, a.summary, a.content,
               ${feedContentExpr},
               ${archiveExpr},
               ${bodyOriginExpr},
               ${readingTimeExpr},
               a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
               a.thumbs_up, a.cleared_at, a.jev_score,
               f.url AS feed_url,
               f.enabled AS feed_enabled,
               f.use_proxy AS feed_use_proxy,
               f.fetch_full_text AS feed_fetch_full_text,
               f.css_selector AS feed_css_selector,
               f.remove_selector AS feed_remove_selector,
               f.url_rewrite_rules AS feed_url_rewrite_rules,
               f.auth_username AS feed_auth_username,
               f.auth_password AS feed_auth_password,
               f.cookie_header AS feed_cookie_header,
               f.user_agent AS feed_user_agent,
               f.custom_headers AS feed_custom_headers,
               am.analysis_status AS ai_analysis_status,
               am.processed_at AS ai_processed_at,
               am.summary AS ai_summary
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as ArticleCrawlRow | undefined;
}

function hasAutomatedMarkRead(articleId: string): boolean {
  const state = getDb()
    .prepare(
      `
        SELECT interaction_type,
               COALESCE(
                 json_extract(
                   CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
                   '$.auto'
                 ),
                 0
               ) AS is_auto
        FROM user_interactions
        WHERE article_id = ?
          AND interaction_type IN ('read', 'open', 'unread')
          AND COALESCE(
            json_extract(
              CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
              '$.undone_at'
            ),
            0
          ) = 0
        ORDER BY timestamp DESC, rowid DESC
        LIMIT 1
      `,
    )
    .get(articleId) as
    { interaction_type: string; is_auto: number | boolean | null } | undefined;
  return state?.interaction_type === 'read' && Number(state.is_auto) === 1;
}

export function isArticleBlockedForBackgroundCrawl(
  row: Pick<
    ArticleCrawlRow,
    'id' | 'read' | 'hidden' | 'rejected' | 'thumbs_down' | 'cleared_at'
  > &
    Partial<
      Pick<ArticleCrawlRow, 'saved' | 'content' | 'summary' | 'body_origin'>
    >,
): boolean {
  if (row.cleared_at != null || row.rejected || row.thumbs_down) {
    return true;
  }
  if (row.read && !row.saved && hasAutomatedMarkRead(row.id)) {
    return true;
  }
  if (!row.hidden) {
    return false;
  }
  // Preserve the saved empty-stub recovery path. Upgrading existing text
  // must still respect an explicit hide.
  if (row.saved && !hasNonEmptyArticleBody(row.content)) return false;
  if (hasExplicitHide(row.id)) return true;
  if (row.saved && !hasStoredFullArticleText(row)) return false;
  // `hide_on_open = 'true'` marks read=1 and hidden=1 when opening an article
  // in app mode without an explicit `hide` interaction. Allow those reader-open
  // crawls and saved-summary upgrades to finish in the background while still
  // skipping unread model-hidden rows.
  if (row.read) {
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
    allowSavedUpgrade?: boolean;
  },
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (
    !options.allowSavedUpgrade &&
    !options.force &&
    row.saved &&
    (Boolean(options.forceOverwrite) || hasStoredFullArticleText(row))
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

export type ResolvedPublisherTargetUrl =
  | {
      ok: true;
      url: string;
      rewritten: boolean;
    }
  | {
      ok: false;
      error: string;
      ssrfBlocked: boolean;
    };

export function resolveArticlePublisherTargetUrl(
  row: Pick<ArticleCrawlRow, 'url' | 'external_url'> & {
    feed_url_rewrite_rules?: string | null;
  },
): ResolvedPublisherTargetUrl {
  const rawUrl = (row.external_url || '').trim() || row.url;
  if (!rawUrl) {
    return {
      ok: false,
      error: 'Article has no publisher URL',
      ssrfBlocked: false,
    };
  }
  const rewriteRule = row.feed_url_rewrite_rules?.trim();
  if (!rewriteRule) {
    return { ok: true, url: rawUrl, rewritten: false };
  }
  const rewritten = applyUrlRewriteRule(rawUrl, rewriteRule);
  if (!rewritten.ok) {
    return {
      ok: false,
      error: rewritten.error,
      ssrfBlocked: rewritten.ssrfBlocked,
    };
  }
  return {
    ok: true,
    url: rewritten.url,
    rewritten: rewritten.rewritten,
  };
}

export function getArticlePublisherTargetUrl(
  row: Pick<ArticleCrawlRow, 'url' | 'external_url'> & {
    feed_url_rewrite_rules?: string | null;
  },
): string {
  const resolved = resolveArticlePublisherTargetUrl(row);
  return resolved.ok ? resolved.url : '';
}

function getTableColumnNames(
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
  draft?: DraftFeedPublisherAuthInput,
): {
  options?: Omit<PublisherArticleRequestOptions, 'removeSelector'>;
  hasSensitiveHeaders: boolean;
  hasStoredCredentials: boolean;
  unreadableError?: string;
  secrets: string[];
} {
  if (!feedId) {
    return {
      hasSensitiveHeaders: false,
      hasStoredCredentials: false,
      secrets: [],
    };
  }
  const cols = getTableColumnNames(db, 'feeds');
  const hasAuthCols =
    cols.has('auth_username') ||
    cols.has('auth_password') ||
    cols.has('cookie_header') ||
    cols.has('user_agent') ||
    cols.has('custom_headers');
  if (!hasAuthCols && !draft) {
    return {
      hasSensitiveHeaders: false,
      hasStoredCredentials: false,
      secrets: [],
    };
  }

  const selectCols = ['url'];
  if (cols.has('auth_username')) selectCols.push('auth_username');
  if (cols.has('auth_password')) selectCols.push('auth_password');
  if (cols.has('cookie_header')) selectCols.push('cookie_header');
  if (cols.has('user_agent')) selectCols.push('user_agent');
  if (cols.has('custom_headers')) selectCols.push('custom_headers');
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
        custom_headers?: string | null;
        poll_suspended_reason?: string | null;
      }
    | undefined;
  if (!row) {
    return {
      hasSensitiveHeaders: false,
      hasStoredCredentials: false,
      secrets: [],
    };
  }

  return resolveDraftOrStoredFeedPublisherAuth(row, targetUrl, draft);
}

type PublisherFetchDiagnosticsOutcome = {
  extracted: PublisherArticleResult | null;
  failure: PublisherFetchFailure | null;
  credentialsUnreadable?: boolean;
};

const inFlightPublisherFetches = new Map<
  string,
  Promise<PublisherFetchDiagnosticsOutcome>
>();

function buildPublisherSingleflightKey(input: {
  articleId?: string | null;
  targetUrl: string;
  proxyBaseUrl?: string;
  cssSelector?: string;
  removeSelector?: string;
  options?: Omit<PublisherArticleRequestOptions, 'removeSelector'>;
}): string {
  const customHeadersDigest =
    input.options?.customHeaders &&
    Object.keys(input.options.customHeaders).length > 0
      ? Object.entries(input.options.customHeaders)
          .map(([k, v]) => [k.toLowerCase(), v] as const)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}:${v}`)
          .join('\0')
      : '';
  const authDigest =
    input.options?.authorization || input.options?.cookie || customHeadersDigest
      ? crypto
          .createHash('sha256')
          .update(
            `${input.options?.authorization ?? ''}\0${input.options?.cookie ?? ''}\0${customHeadersDigest}`,
          )
          .digest('hex')
      : '';
  return JSON.stringify([
    input.articleId?.trim() || '',
    input.targetUrl,
    input.proxyBaseUrl || '',
    input.cssSelector || '',
    input.removeSelector || '',
    input.options?.feedOrigin || '',
    input.options?.userAgent || '',
    authDigest,
  ]);
}

async function fetchArticlePublisherWithDiagnostics(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & {
    id?: string | null;
    feed_id?: string | null;
    feed_url?: string | null;
    feed_remove_selector?: string | null;
    feed_url_rewrite_rules?: string | null;
    feed_auth_username?: string | null;
    feed_auth_password?: string | null;
    feed_cookie_header?: string | null;
    feed_custom_headers?: string | null;
  },
  options: { now?: number | (() => number) } = {},
): Promise<PublisherFetchDiagnosticsOutcome> {
  const resolvedTarget = resolveArticlePublisherTargetUrl(row);
  if (!resolvedTarget.ok) {
    return {
      extracted: null,
      failure: {
        error: resolvedTarget.error,
        retryable: false,
        permanent: true,
        ...(resolvedTarget.ssrfBlocked ? { ssrfBlocked: true } : {}),
      },
    };
  }
  const targetUrl = resolvedTarget.url;
  const rowStoredSecrets = inspectStoredFeedSecrets({
    auth_password: row.feed_auth_password,
    cookie_header: row.feed_cookie_header,
    custom_headers: row.feed_custom_headers,
  });
  if (rowStoredSecrets.unreadableError) {
    return {
      extracted: null,
      failure: {
        error: rowStoredSecrets.unreadableError,
        retryable: true,
        permanent: false,
      },
      credentialsUnreadable: true,
    };
  }
  const rowHasStoredCredentials = hasStoredSensitiveFeedCredentials({
    auth_username: row.feed_auth_username,
    auth_password: row.feed_auth_password,
    cookie_header: row.feed_cookie_header,
    custom_headers: row.feed_custom_headers,
  });
  const auth = row.feed_id
    ? readSchemaTolerantFeedPublisherAuth(getDb(), row.feed_id, targetUrl)
    : {
        options: undefined,
        hasSensitiveHeaders: Boolean(
          rowHasStoredCredentials &&
          (!row.feed_url || isSameHttpOrigin(targetUrl, row.feed_url)),
        ),
        hasStoredCredentials: rowHasStoredCredentials,
        unreadableError: undefined,
      };
  if (auth.unreadableError) {
    return {
      extracted: null,
      failure: {
        error: auth.unreadableError,
        retryable: true,
        permanent: false,
      },
      credentialsUnreadable: true,
    };
  }
  const proxyBaseUrl =
    row.feed_use_proxy && !auth.hasSensitiveHeaders
      ? getConfiguredProxyBaseUrl()
      : undefined;
  const cssSelector = row.feed_css_selector?.trim() || undefined;
  const removeSelector = row.feed_remove_selector?.trim() || undefined;

  const singleflightKey = buildPublisherSingleflightKey({
    articleId: row.id,
    targetUrl,
    proxyBaseUrl,
    cssSelector,
    removeSelector,
    options: auth.options,
  });
  const existingFlight = inFlightPublisherFetches.get(singleflightKey);
  if (existingFlight) {
    return await existingFlight;
  }

  const invokePublisherFetch = () =>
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

  const flightPromise =
    (async (): Promise<PublisherFetchDiagnosticsOutcome> => {
      try {
        const { value, failure: diagFailure } =
          'withPublisherFetchDiagnostics' in archiveModule &&
          typeof archiveModule.withPublisherFetchDiagnostics === 'function'
            ? await archiveModule.withPublisherFetchDiagnostics(
                invokePublisherFetch,
                options,
              )
            : {
                value: await invokePublisherFetch(),
                failure: undefined,
              };
        if (value && !value.content?.trim()) {
          const retryable = Boolean(value.retryable ?? diagFailure?.retryable);
          const httpStatus = value.httpStatus ?? diagFailure?.httpStatus;
          const retryAt = value.retryAt ?? diagFailure?.retryAt;
          const ssrfBlocked = value.ssrfBlocked ?? diagFailure?.ssrfBlocked;
          const reason = diagFailure?.reason;
          return {
            extracted: null,
            failure: {
              error:
                value.error ||
                diagFailure?.error ||
                'Failed to extract full text from publisher',
              retryable,
              permanent: !retryable,
              ...(httpStatus !== undefined ? { httpStatus } : {}),
              ...(retryAt !== undefined ? { retryAt } : {}),
              ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
              ...(reason ? { reason } : {}),
            },
          };
        }

        if (!value) {
          return { extracted: null, failure: diagFailure ?? null };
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
    })().finally(() => {
      if (inFlightPublisherFetches.get(singleflightKey) === flightPromise) {
        inFlightPublisherFetches.delete(singleflightKey);
      }
    });

  inFlightPublisherFetches.set(singleflightKey, flightPromise);
  return await flightPromise;
}

export async function fetchArticlePublisherOutcome(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & {
    id?: string | null;
    feed_id?: string | null;
    feed_remove_selector?: string | null;
    feed_url_rewrite_rules?: string | null;
  },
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
  readingTimeMinutes?: number | null;
  aiSummary?: string | null;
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
    clearAiJobs?: boolean;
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
  const hasBodyOrigin = hasArticleBodyOriginColumn(db);
  const hasReadingTime = hasArticleReadingTimeColumn(db);
  const hasFeedContent = hasArticleFeedContentColumn(db);
  const readingTimeMinutes = hasReadingTime
    ? estimateReadingTimeMinutes(options.content, 'crawled')
    : null;
  const feedContentPreserveClause =
    hasFeedContent && hasBodyOrigin
      ? "feed_content = CASE WHEN COALESCE(feed_content, '') = '' AND COALESCE(body_origin, '') IN ('summary', 'full') THEN content ELSE feed_content END,\n                "
      : '';
  const bodyOriginSetClause = hasBodyOrigin
    ? "body_origin = 'crawled',\n                "
    : '';
  const readingTimeSetClause = hasReadingTime
    ? 'reading_time_minutes = ?,\n                '
    : '';
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const baseParams: Array<string | number | null> = [
    ...(nextTitle !== null ? [nextTitle] : []),
    options.content,
    ...(hasReadingTime ? [readingTimeMinutes] : []),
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
            SET ${titleSetClause}${feedContentPreserveClause}content = ?,
                ${bodyOriginSetClause}${readingTimeSetClause}image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET ${titleSetClause}${feedContentPreserveClause}content = ?,
                ${bodyOriginSetClause}${readingTimeSetClause}image_url = COALESCE(NULLIF(image_url, ''), ?),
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
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
      `,
    ).run(articleId);
  } else if (options.clearJev) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status != 'processing'
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
      `,
    ).run(articleId);
  }

  if (options.clearAiJobs) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'ai_process'
          AND status IN ('completed', 'failed')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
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

export function updateArticleArchiveSnapshot(
  articleId: string,
  options: {
    content: string;
    title?: string | null;
    archiveUrl?: string | null;
    imageUrl?: string | null;
    now?: number;
  },
  db = getDb(),
): boolean {
  if (!hasArticleArchiveColumns(db)) return false;
  const commitNow = options.now ?? Date.now();
  const nextArchiveTitle =
    typeof options.title === 'string' && options.title.trim()
      ? options.title.trim()
      : '';
  const nextArchiveUrl =
    typeof options.archiveUrl === 'string' && options.archiveUrl.trim()
      ? options.archiveUrl.trim()
      : '';

  const update = db
    .prepare(
      `
        UPDATE articles
        SET archive_content = ?,
            archive_title = ?,
            archive_url = ?,
            image_url = COALESCE(NULLIF(image_url, ''), ?),
            updated_at = ?
        WHERE id = ?
      `,
    )
    .run(
      options.content,
      nextArchiveTitle,
      nextArchiveUrl,
      options.imageUrl || null,
      commitNow,
      articleId,
    );

  return update.changes > 0;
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
    force?: boolean;
    forceOverwrite?: boolean;
    selectorMatched?: boolean;
    removedSelectorMatched?: boolean;
    settleCrawlJob?: boolean;
    now?: number;
  },
): ContentUpgradeOutcome {
  const db = getDb();
  const commitNow = options.now ?? Date.now();
  const queueAi = isAiProcessingConfigured();
  const interactive = options.source !== 'background_crawl';
  const allowSavedUpgrade =
    options.source === 'manual' || options.source === 'archive';
  const selectorMatched = Boolean(options.selectorMatched);
  const removedSelectorMatched = Boolean(options.removedSelectorMatched);
  const shouldSettleCrawlJob = options.settleCrawlJob ?? interactive;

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
            feedId: fresh.feed_id,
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
        allowSavedUpgrade,
      });
      if (freshSkip) {
        return {
          outcome: {
            ...freshSkip,
            queuedWork: false,
            feedId: fresh.feed_id,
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
      const freshContentHasValidBody = hasNonEmptyArticleBody(fresh.content);
      const freshContentPlainText = freshContentHasValidBody
        ? stripHtml(fresh.content || '')
        : '';
      const freshSummaryPlainLength = stripHtml(fresh.summary || '').length;
      const previousLength = Math.max(
        freshContentPlainText.length,
        freshSummaryPlainLength,
      );
      const hasCssSelector = Boolean(
        fresh.feed_css_selector?.trim() || fresh.feed_remove_selector?.trim(),
      );
      const htmlChanged = sanitizedContent !== (fresh.content || '');
      const plainTextChanged = extractedPlainText !== freshContentPlainText;
      const allowArchivePaywallReplacement =
        options.source === 'archive' &&
        plainTextChanged &&
        extractedPlainLength >= MIN_EXTRACTED_ARTICLE_TEXT_LENGTH &&
        extractedPlainLength > freshSummaryPlainLength &&
        isLikelyTruncatedOrPaywalledArticleBody(fresh.content, fresh.summary) &&
        !isLikelyTruncatedOrPaywalledArticleBody(
          sanitizedContent,
          fresh.summary,
        );
      const isManualOrArchiveSource =
        options.source === 'manual' || options.source === 'archive';
      const allowSelectorShorterReplacement =
        htmlChanged &&
        extractedPlainLength > 0 &&
        (Boolean(options.forceOverwrite) ||
          removedSelectorMatched ||
          (selectorMatched &&
            (Boolean(options.force) ||
              (isManualOrArchiveSource ? plainTextChanged : hasCssSelector))));
      const allowForcedManualShorterReplacement =
        options.source === 'manual' &&
        Boolean(options.force) &&
        extractedPlainLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
        (plainTextChanged || htmlChanged || fresh.body_origin !== 'crawled');
      const allowForcedShorterReplacement =
        allowForcedManualShorterReplacement ||
        ((Boolean(options.force) ||
          (isManualOrArchiveSource && hasCssSelector)) &&
          extractedPlainLength > freshSummaryPlainLength &&
          (isManualOrArchiveSource
            ? extractedPlainLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
              plainTextChanged
            : htmlChanged));
      const textUpgraded =
        extractedPlainLength > previousLength ||
        allowArchivePaywallReplacement ||
        allowSelectorShorterReplacement ||
        allowForcedShorterReplacement;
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
            feedId: fresh.feed_id,
            ...(selectorMatched ? { selectorMatched: true } : {}),
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      if (!textUpgraded && restoresMissingIds) {
        const repaired = updateArticleExtractedContent(
          articleId,
          {
            title: options.title,
            content: sanitizedContent,
            imageUrl: options.imageUrl,
            now: commitNow,
            expectedContent:
              options.expectedCurrentContent !== undefined
                ? options.expectedCurrentContent
                : fresh.content,
          },
          db,
        );
        if (!repaired) {
          return {
            outcome: {
              status: 'conflict',
              upgraded: false,
              queuedWork: false,
              feedId: fresh.feed_id,
            } satisfies ContentUpgradeOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            hasRankingRefreshMarker: false,
            feedId: fresh.feed_id,
          };
        }

        const repairNextTitle =
          typeof options.title === 'string' && options.title.trim()
            ? options.title.trim()
            : fresh.title;
        const repairPromptUnchanged = areArticlePromptInputsEquivalent(
          {
            title: fresh.title,
            author: fresh.author,
            categories: fresh.categories,
            summary: fresh.summary,
            content: fresh.content,
          },
          {
            title: repairNextTitle,
            author: fresh.author,
            categories: fresh.categories,
            summary: fresh.summary,
            content: sanitizedContent,
          },
        );

        if (shouldSettleCrawlJob) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: true,
            result: {
              upgraded: true,
              status: 'upgraded',
              source: options.source,
              ...(options.source === 'archive' && archiveBaseUrl
                ? { archiveUrl: archiveBaseUrl }
                : {}),
              ...(selectorMatched ? { selectorMatched: true } : {}),
              ...(repairPromptUnchanged ? { promptUnchanged: true } : {}),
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
            feedId: fresh.feed_id,
            ...(selectorMatched ? { selectorMatched: true } : {}),
            ...(repairPromptUnchanged ? { promptUnchanged: true } : {}),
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
          markReadyAiStale:
            promptChanged &&
            hasAnalysisText &&
            (!fresh.hidden ||
              isSaved ||
              (!fresh.cleared_at &&
                !fresh.rejected &&
                !fresh.thumbs_down &&
                !hasExplicitHide(articleId, db) &&
                !hasSuppressedAutoHide(articleId, db))),
          expectedContent:
            options.expectedCurrentContent !== undefined
              ? options.expectedCurrentContent
              : fresh.content,
        },
        db,
      );
      if (!applied) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            queuedWork: false,
            feedId: fresh.feed_id,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      if (shouldSettleCrawlJob) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: true,
          result: {
            upgraded: true,
            status: 'upgraded',
            source: options.source,
            ...(options.source === 'archive' && archiveBaseUrl
              ? { archiveUrl: archiveBaseUrl }
              : {}),
            ...(selectorMatched ? { selectorMatched: true } : {}),
            ...(!promptChanged ? { promptUnchanged: true } : {}),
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
          feedId: fresh.feed_id,
          ...(selectorMatched ? { selectorMatched: true } : {}),
          ...(!promptChanged ? { promptUnchanged: true } : {}),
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
    now?: number | (() => number);
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const initialNow =
    typeof options.now === 'function'
      ? options.now()
      : (options.now ?? Date.now());
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options);
  if (initialSkip || !initial) {
    if (initial) {
      queueFallbackScoringAfterTerminalCrawl(articleId, { now: initialNow });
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

  const initialTarget = resolveArticlePublisherTargetUrl(initial);
  if (!initialTarget.ok) {
    return {
      status: 'failed',
      upgraded: false,
      error: initialTarget.error,
      retryable: false,
      ...(initialTarget.ssrfBlocked ? { ssrfBlocked: true } : {}),
    };
  }

  const { extracted, failure, credentialsUnreadable } =
    await fetchArticlePublisherWithDiagnostics(initial, { now: options.now });
  if (!extracted || !extracted.content?.trim()) {
    const retryable = Boolean(extracted?.retryable ?? failure?.retryable);
    const retryAt = extracted?.retryAt ?? failure?.retryAt;
    const httpStatus = extracted?.httpStatus ?? failure?.httpStatus;
    const ssrfBlocked = extracted?.ssrfBlocked ?? failure?.ssrfBlocked;
    const failureReason = credentialsUnreadable
      ? ('credentials_unreadable' as const)
      : failure?.reason;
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
      ...(failureReason ? { failureReason } : {}),
    };
  }

  const selectorMatched = Boolean(extracted.selectorMatched);
  const commitNow =
    typeof options.now === 'function'
      ? options.now()
      : (options.now ?? Date.now());
  const source: ContentUpgradeSource =
    options.source ?? (options.interactive ? 'app_open' : 'background_crawl');
  const upgraded = applyArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    source,
    allowFootnoteIdRepair: options.interactive,
    force: options.force,
    forceOverwrite: options.forceOverwrite,
    selectorMatched,
    removedSelectorMatched: Boolean(extracted.removedSelectorMatched),
    settleCrawlJob: false,
    now: commitNow,
  });

  if (upgraded.status === 'skipped') {
    if (upgraded.reason !== 'article_not_found') {
      queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    }
    if (
      options.broadcast !== false &&
      upgraded.reason !== 'article_not_found'
    ) {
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
    return {
      status: 'unchanged',
      upgraded: false,
      content: initial.content || '',
      imageUrl: initial.image_url || '',
      extractedLength: stripHtml(extracted.content).length,
      previousLength: getStoredPlainTextLength(
        initial.content,
        initial.summary,
      ),
      ...(selectorMatched ? { selectorMatched: true } : {}),
    };
  }
  if (upgraded.status === 'unchanged') {
    const freshAfterUnchanged = getArticleCrawlRow(articleId, db);
    const coalescedConcurrentUpgrade =
      freshAfterUnchanged?.body_origin === 'crawled' &&
      (freshAfterUnchanged.content || '') !== (initial.content || '');
    if (coalescedConcurrentUpgrade && freshAfterUnchanged) {
      let queuedWork = false;
      if (
        options.interactive &&
        isAiProcessingConfigured() &&
        isArticleEligibleForInteractiveAi(articleId, db)
      ) {
        queuedWork = Boolean(
          enqueueAiProcess(articleId, {
            feedId: freshAfterUnchanged.feed_id,
            now: commitNow,
            interactive: true,
          }),
        );
      }
      const concurrentPromptUnchanged = areArticlePromptInputsEquivalent(
        {
          title: initial.title,
          author: initial.author,
          categories: initial.categories,
          summary: initial.summary,
          content: initial.content,
        },
        {
          title: freshAfterUnchanged.title,
          author: freshAfterUnchanged.author,
          categories: freshAfterUnchanged.categories,
          summary: freshAfterUnchanged.summary,
          content: freshAfterUnchanged.content,
        },
      );
      return {
        status: 'upgraded',
        upgraded: true,
        content: freshAfterUnchanged.content || upgraded.content,
        imageUrl: freshAfterUnchanged.image_url || upgraded.imageUrl,
        extractedLength: upgraded.extractedLength,
        previousLength: getStoredPlainTextLength(
          initial.content,
          initial.summary,
        ),
        queuedWork,
        ...(selectorMatched ? { selectorMatched: true } : {}),
        ...(concurrentPromptUnchanged ? { promptUnchanged: true } : {}),
      };
    }

    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    if (options.broadcast !== false) {
      broadcastArticleUpdated({
        articleId,
        feedId: upgraded.feedId ?? initial.feed_id,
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
      feedId: upgraded.feedId ?? initial.feed_id,
      status: 'upgraded',
      upgraded: true,
      ...(upgraded.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
        ? { content: upgraded.content }
        : {}),
      ...(upgraded.imageUrl ? { imageUrl: upgraded.imageUrl } : {}),
      bodyOrigin: 'crawled',
      readingTimeMinutes: estimateReadingTimeMinutes(
        upgraded.content,
        'crawled',
      ),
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
    ...(upgraded.promptUnchanged ? { promptUnchanged: true } : {}),
  };
}
