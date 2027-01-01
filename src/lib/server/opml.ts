import type Database from 'better-sqlite3';
import { DOMParser } from 'linkedom';
import { normalizeCategory } from '#lib/category.ts';
import {
  clearPendingRedirectMetadata,
  extractPendingRedirectUrlFromMetadata,
} from '#lib/redirect-banner.ts';
import { decodeHtmlEntities, decodeXmlBytes } from '#lib/utils/format.ts';
import { redactSecrets } from './ai/redact.ts';
import { validateCssSelector } from './archive.ts';
import { validateUrlRewriteRule } from './feed/url-rewrite.ts';
import { getDb } from './db/index.ts';
import { excludeSavedPagesFeedSql } from './saved-pages.ts';
import { excludeWebhookFeedSql } from './webhook-ingest.ts';
import { isRedditUrl, normalizeRedditUrl } from './sources/reddit.ts';
import {
  mergeWebScrapeSourceMetadata,
  parseWebScrapeSourceMetadata,
  validateWebScrapeSelectors,
} from './sources/web-scrape.ts';
import {
  CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
  extractFeedUrlCredentials,
  hasCustomAuthorizationHeader,
  inspectStoredFeedSecrets,
  protectFeedCustomHeaders,
  protectFeedSecret,
  redactUrlCredentials,
  revealFeedCustomHeaders,
  revealFeedSecret,
  validateFeedAuthPassword,
  validateFeedAuthUsername,
  validateFeedCookieHeader,
  validateFeedUserAgent,
} from './feed-auth.ts';
import {
  clearBackfillExhaustedMetadata,
  isBackfillExhaustedInMetadata,
} from './feed/backfill.ts';
import {
  escapeBareAmpersands,
  extractBlogrollCandidatesFromHtml,
  extractBlogrollCandidatesFromLinkHeader,
  extractRssSourceBlogrollUrl,
  normalizePublicBlogrollUrl,
} from './feed/fetcher.ts';
import {
  normalizeFeedFilterRulesText,
  parseFeedFilterRulesFields,
} from './feed/filter-rules.ts';
import {
  cancelQueuedArticleWorkForFeeds,
  cancelQueuedCrawlWorkForFeeds,
  cancelQueuedFeedFetchJobsForFeeds,
  clearFailedArticleCrawlTombstonesForFeeds,
  enqueueFeedFetchBatch,
  enqueueFeedsCrawlBackfill,
  enqueueUnreadStubCrawlsForFeeds,
  retryFailedArticleCrawlsForFeed,
  stampLegacyCrawlJobSettingsForFeeds,
  type LegacyCrawlSettingsInput,
  type UnreadStubCrawlFeedEntry,
} from './feed/job-queue.ts';
import { reconcileResumedFeeds } from './feed/resume.ts';
import {
  cancelActiveFetchLogsForFeeds,
  extractSuspendedRedirectTargetUrl,
  indexNormalizedRedditFeeds,
  normalizeFeedUrl,
  parseRedditSourceMetadata,
  registerNormalizedRedditFeed,
  serializeRedditSourceMetadata,
} from './feed-management.ts';
import { isSameFeedAuthScope } from './feed-preview.ts';
import { normalizeExplicitFeedUriOrHandle } from './source-url.ts';
import { isArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { isArticleSort } from '#lib/constants/article-sort.ts';
import {
  isDedupStrategy,
  normalizeDedupStrategy,
  type DedupStrategy,
} from '#lib/constants/dedup-strategies.ts';
import {
  BROWSER_USER_AGENT,
  DEFAULT_MAX_REDIRECTS,
  fetchSafe,
  MAX_FEED_RESPONSE_BYTES,
  readResponseText,
  SafeFetchError,
  validatePublicUrl,
} from './network.ts';
import { wakePoller } from './poller.ts';
import {
  MAX_AUTO_MARK_READ_DAYS,
  MAX_MAX_UNREAD_ITEMS,
  MIN_AUTO_MARK_READ_DAYS,
} from './settings.ts';
import crypto from 'node:crypto';

type OpmlExportFeedRow = {
  url: string;
  title: string | null;
  site_url: string | null;
  description: string | null;
  icon_url: string | null;
  category: string | null;
  source_type: string | null;
  source_metadata: string | null;
  enabled: number | null;
  use_proxy: number | null;
  fetch_full_text: number | null;
  css_selector: string | null;
  auth_username?: string | null;
  user_agent: string | null;
  remove_selector: string | null;
  url_rewrite_rules: string | null;
  open_mode: string | null;
  default_sort: string | null;
  dedup_strategy?: string | null;
  poll_interval_mins: number | null;
  auto_mark_read_days: number | null;
  max_unread_items: number | null;
  custom_title: number | null;
  block_rules: string | null;
  keep_rules: string | null;
  mark_read_rules: string | null;
  auto_save_rules: string | null;
  auto_tag_rules: string | null;
  hide_globally: number | null;
  ignore_entry_updates: number | null;
  blogroll_url: string | null;
  poll_suspended_reason?: string | null;
  redirected_from_url?: string | null;
};

type ExistingOpmlFeedRow = {
  id: string;
  url: string;
  title: string | null;
  custom_title: number | null;
  description: string | null;
  site_url: string | null;
  icon_url: string | null;
  category: string | null;
  source_type: string | null;
  source_metadata: string | null;
  enabled: number | null;
  use_proxy: number | null;
  fetch_full_text: number | null;
  css_selector: string | null;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  custom_headers?: string | null;
  user_agent: string | null;
  remove_selector: string | null;
  url_rewrite_rules: string | null;
  open_mode: string | null;
  default_sort: string | null;
  dedup_strategy?: string | null;
  poll_interval_mins: number | null;
  auto_mark_read_days: number | null;
  max_unread_items: number | null;
  block_rules: string | null;
  keep_rules: string | null;
  mark_read_rules: string | null;
  auto_save_rules: string | null;
  auto_tag_rules: string | null;
  hide_globally: number | null;
  ignore_entry_updates: number | null;
  blogroll_url: string | null;
  error_count: number | null;
  last_error: string | null;
  last_http_status: number | null;
  last_fetch_status: string | null;
  poll_suspended_reason: string | null;
  redirected_from_url: string | null;
  updated_at: number | null;
};

const ALLOWED_OPML_SUSPENDED_REASONS = new Set([
  'gone_410',
  'error_limit',
  'duplicate_redirect',
  'auth_redirect',
]);

function isAllowedOpmlSuspendedReason(value: string): boolean {
  return ALLOWED_OPML_SUSPENDED_REASONS.has(value);
}

export { redactUrlCredentials };

function parseHttpXmlUrl(value: string): URL | null {
  if (!value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url;
  } catch {
    return null;
  }
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiWordChar(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 0x5f;
}

function isAsciiSchemeChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    isAsciiDigit(code) ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x2e
  );
}

function isWhitespaceCode(code: number): boolean {
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function hasWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isWhitespaceCode(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
}

function isAuthorityTerminator(code: number): boolean {
  return (
    code === 0x2f || code === 0x3f || code === 0x23 || isWhitespaceCode(code)
  );
}

function hasSchemeAt(value: string, start: number): number {
  if (start >= value.length || !isAsciiAlpha(value.charCodeAt(start))) {
    return -1;
  }
  let i = start + 1;
  while (i < value.length && isAsciiSchemeChar(value.charCodeAt(i))) {
    i += 1;
  }
  return i < value.length && value.charCodeAt(i) === 0x3a ? i : -1;
}

function startsWithUrlScheme(value: string): boolean {
  const colonIndex = hasSchemeAt(value, 0);
  if (colonIndex === -1) return false;
  if (
    value.charCodeAt(colonIndex + 1) === 0x2f &&
    value.charCodeAt(colonIndex + 2) === 0x2f
  ) {
    return true;
  }
  if (colonIndex === 4 && value.slice(0, 5).toLowerCase() === 'feed:') {
    const nestedColonIndex = hasSchemeAt(value, 5);
    return (
      nestedColonIndex !== -1 &&
      value.charCodeAt(nestedColonIndex + 1) === 0x2f &&
      value.charCodeAt(nestedColonIndex + 2) === 0x2f
    );
  }
  return false;
}

function hasValidSchemeBefore(value: string, colonIndex: number): boolean {
  let p = colonIndex - 1;
  while (p >= 0 && isAsciiSchemeChar(value.charCodeAt(p))) {
    if (
      isAsciiAlpha(value.charCodeAt(p)) &&
      (p === 0 || !isAsciiWordChar(value.charCodeAt(p - 1)))
    ) {
      return true;
    }
    p -= 1;
  }
  return false;
}

export function sanitizeOpmlTitle(rawTitle: string | undefined): string {
  if (!rawTitle) return '';
  if (!rawTitle.includes('://')) return rawTitle;

  const trimmed = rawTitle.trim();
  if (startsWithUrlScheme(trimmed) && !hasWhitespace(trimmed)) {
    return redactUrlCredentials(trimmed);
  }

  let result = '';
  let copyFrom = 0;
  let searchFrom = 0;

  while (searchFrom < rawTitle.length) {
    const delimIndex = rawTitle.indexOf('://', searchFrom);
    if (delimIndex === -1) break;

    const authorityStart = delimIndex + 3;
    if (!hasValidSchemeBefore(rawTitle, delimIndex)) {
      searchFrom = authorityStart;
      continue;
    }

    let authorityEnd = authorityStart;
    let lastAtIndex = -1;
    while (authorityEnd < rawTitle.length) {
      const code = rawTitle.charCodeAt(authorityEnd);
      if (isAuthorityTerminator(code)) break;
      if (code === 0x40) {
        lastAtIndex = authorityEnd;
      }
      authorityEnd += 1;
    }

    if (lastAtIndex > authorityStart) {
      result += rawTitle.slice(copyFrom, authorityStart);
      copyFrom = lastAtIndex + 1;
    }

    searchFrom = Math.max(authorityStart, authorityEnd - 1);
  }

  return copyFrom === 0 ? rawTitle : result + rawTitle.slice(copyFrom);
}

function safeRevealSecretForCompare(stored: string | null | undefined): string {
  if (!stored) return '';
  try {
    const revealed = revealFeedSecret(stored);
    return revealed || `\u0000unreadable:${stored}`;
  } catch {
    return `\u0000unreadable:${stored}`;
  }
}

const FRSS_UNICITY_CRITERIA_TO_DEDUP_STRATEGY: Record<string, DedupStrategy> = {
  id: 'default',
  link: 'url',
  'sha1:title': 'title',
  'sha1:link_published_title': 'url_and_title',
};

const DEDUP_STRATEGY_TO_FRSS_UNICITY_CRITERIA: Record<
  Exclude<DedupStrategy, 'default'>,
  string
> = {
  url: 'link',
  title: 'sha1:title',
  url_and_title: 'sha1:link_published_title',
};

function parseOpmlDedupStrategy(
  outline: Pick<OpmlOutline, 'fmmDedupStrategy' | 'frssUnicityCriteria'>,
): DedupStrategy | undefined {
  if (outline.fmmDedupStrategy !== undefined) {
    const trimmed = outline.fmmDedupStrategy.trim();
    if (isDedupStrategy(trimmed)) {
      return trimmed;
    }
  }
  if (outline.frssUnicityCriteria !== undefined) {
    const mapped =
      FRSS_UNICITY_CRITERIA_TO_DEDUP_STRATEGY[
        outline.frssUnicityCriteria.trim().toLowerCase()
      ];
    if (mapped) {
      return mapped;
    }
  }
  return undefined;
}

function renderOutlineAttributes(feed: OpmlExportFeedRow): string {
  const xmlUrl = redactUrlCredentials(getExportUrl(feed));
  const rawTitle = feed.title?.trim() ? feed.title : xmlUrl;
  const exportTitle = sanitizeOpmlTitle(rawTitle);
  const attrs: string[] = [
    `text="${escapeXml(exportTitle)}"`,
    'type="rss"',
    `xmlUrl="${escapeXml(xmlUrl)}"`,
  ];
  if (feed.site_url) {
    const cleanSiteUrl = redactUrlCredentials(feed.site_url.trim());
    if (cleanSiteUrl) {
      attrs.push(`htmlUrl="${escapeXml(cleanSiteUrl)}"`);
    }
  }
  if (feed.description) {
    attrs.push(`description="${escapeXml(feed.description)}"`);
  }
  if (feed.icon_url) {
    const cleanIconUrl = redactUrlCredentials(feed.icon_url.trim());
    if (safeHttpUrl(cleanIconUrl)) {
      attrs.push(`fmmIconUrl="${escapeXml(cleanIconUrl)}"`);
    }
  }
  if (feed.enabled !== undefined && feed.enabled !== null) {
    attrs.push(`fmmEnabled="${Number(feed.enabled) ? 'true' : 'false'}"`);
  }
  if (feed.use_proxy !== undefined && feed.use_proxy !== null) {
    attrs.push(`fmmUseProxy="${Number(feed.use_proxy) ? 'true' : 'false'}"`);
  }
  if (feed.fetch_full_text !== undefined && feed.fetch_full_text !== null) {
    const fullTextEnabled = Boolean(Number(feed.fetch_full_text));
    attrs.push(`fmmFetchFullText="${fullTextEnabled ? 'true' : 'false'}"`);
    if (fullTextEnabled) {
      attrs.push('crawler="true"');
    }
  }
  if (feed.css_selector && feed.css_selector.trim()) {
    attrs.push(`fmmCssSelector="${escapeXml(feed.css_selector.trim())}"`);
  }
  if (feed.user_agent && feed.user_agent.trim()) {
    attrs.push(`fmmUserAgent="${escapeXml(feed.user_agent.trim())}"`);
  }
  if (feed.auth_username && feed.auth_username.trim()) {
    const validUsername = validateFeedAuthUsername(feed.auth_username);
    if (validUsername.valid && validUsername.value) {
      attrs.push(`fmmAuthUsername="${escapeXml(validUsername.value)}"`);
    }
  }
  if (feed.remove_selector && feed.remove_selector.trim()) {
    attrs.push(`fmmRemoveSelector="${escapeXml(feed.remove_selector.trim())}"`);
  }
  // Always emitted: blank means clear on import, absent means preserve.
  const trimmedRewriteRule = (feed.url_rewrite_rules ?? '').trim();
  attrs.push(`fmmUrlRewriteRules="${escapeXml(trimmedRewriteRule)}"`);
  if (trimmedRewriteRule) {
    attrs.push(`url_rewrite_rules="${escapeXml(trimmedRewriteRule)}"`);
  }
  if (feed.open_mode && isArticleOpenMode(feed.open_mode)) {
    attrs.push(`fmmOpenMode="${escapeXml(feed.open_mode)}"`);
  }
  // Always emitted: blank means "inherit" (clear on import), absent means "preserve".
  attrs.push(
    `fmmDefaultSort="${isArticleSort(feed.default_sort) ? feed.default_sort : ''}"`,
  );
  const dedupStrategy = normalizeDedupStrategy(feed.dedup_strategy);
  attrs.push(`fmmDedupStrategy="${dedupStrategy}"`);
  if (dedupStrategy !== 'default') {
    attrs.push(
      `frss:unicityCriteria="${DEDUP_STRATEGY_TO_FRSS_UNICITY_CRITERIA[dedupStrategy]}"`,
    );
  }
  if (
    feed.poll_interval_mins !== undefined &&
    feed.poll_interval_mins !== null
  ) {
    attrs.push(`fmmPollIntervalMins="${Number(feed.poll_interval_mins)}"`);
  }
  // Always emitted: blank means "inherit" (clear on import), absent means "preserve".
  const autoMarkReadDays = parseOpmlAutoMarkReadDays(
    String(feed.auto_mark_read_days ?? ''),
  );
  attrs.push(`fmmAutoMarkReadDays="${autoMarkReadDays ?? ''}"`);
  // Always emitted: blank means "unlimited" (clear on import), absent means "preserve".
  const maxUnreadItems = parseOpmlMaxUnreadItems(
    String(feed.max_unread_items ?? ''),
  );
  attrs.push(`fmmMaxUnreadItems="${maxUnreadItems ?? ''}"`);
  if (feed.custom_title !== undefined && feed.custom_title !== null) {
    attrs.push(
      `fmmCustomTitle="${Number(feed.custom_title) ? 'true' : 'false'}"`,
    );
  }
  if (feed.hide_globally !== undefined && feed.hide_globally !== null) {
    attrs.push(
      `fmmHideGlobally="${Number(feed.hide_globally) ? 'true' : 'false'}"`,
    );
  }
  if (
    feed.ignore_entry_updates !== undefined &&
    feed.ignore_entry_updates !== null
  ) {
    const ignoreEntryUpdatesEnabled = Boolean(
      Number(feed.ignore_entry_updates),
    );
    attrs.push(
      `fmmIgnoreEntryUpdates="${ignoreEntryUpdatesEnabled ? 'true' : 'false'}"`,
    );
    if (ignoreEntryUpdatesEnabled) {
      attrs.push('ignore_entry_updates="true"');
    }
  }
  const normalizedBlockRules = normalizeFeedFilterRulesText(feed.block_rules);
  if (normalizedBlockRules) {
    attrs.push(`fmmBlockRules="${escapeXml(normalizedBlockRules)}"`);
  }
  const normalizedKeepRules = normalizeFeedFilterRulesText(feed.keep_rules);
  if (normalizedKeepRules) {
    attrs.push(`fmmKeepRules="${escapeXml(normalizedKeepRules)}"`);
  }
  // Always emitted: blank means clear on import, absent means preserve.
  const normalizedMarkReadRules = normalizeFeedFilterRulesText(
    feed.mark_read_rules,
  );
  attrs.push(`fmmMarkReadRules="${escapeXml(normalizedMarkReadRules)}"`);
  const normalizedAutoSaveRules = normalizeFeedFilterRulesText(
    feed.auto_save_rules,
  );
  attrs.push(`fmmAutoSaveRules="${escapeXml(normalizedAutoSaveRules)}"`);
  const normalizedAutoTagRules = normalizeFeedFilterRulesText(
    feed.auto_tag_rules,
  );
  attrs.push(`fmmAutoTagRules="${escapeXml(normalizedAutoTagRules)}"`);
  if (feed.blogroll_url && feed.blogroll_url.trim()) {
    const safeBlogrollUrl = normalizePublicBlogrollUrl(feed.blogroll_url);
    if (safeBlogrollUrl) {
      attrs.push(`fmmBlogrollUrl="${escapeXml(safeBlogrollUrl)}"`);
    }
  }
  if (feed.poll_suspended_reason && feed.poll_suspended_reason.trim()) {
    const trimmedReason = feed.poll_suspended_reason.trim();
    if (isAllowedOpmlSuspendedReason(trimmedReason)) {
      attrs.push(`fmmSuspendedReason="${escapeXml(trimmedReason)}"`);
    }
  }
  if (feed.redirected_from_url && feed.redirected_from_url.trim()) {
    const cleanRedirectedFrom = redactUrlCredentials(
      feed.redirected_from_url.trim(),
    );
    const safeRedirectedFrom = safeHttpUrl(cleanRedirectedFrom);
    if (safeRedirectedFrom && safeRedirectedFrom !== xmlUrl) {
      attrs.push(`fmmRedirectedFromUrl="${escapeXml(safeRedirectedFrom)}"`);
    }
  }
  if (feed.source_type === 'web_scrape') {
    const webScrapeSelectors = parseWebScrapeSourceMetadata(
      feed.source_metadata,
    );
    if (webScrapeSelectors) {
      attrs.push('fmmSourceType="web_scrape"');
      attrs.push(
        `fmmWebScrapeItemSelector="${escapeXml(webScrapeSelectors.item_selector)}"`,
      );
      attrs.push(
        `fmmWebScrapeTitleSelector="${escapeXml(webScrapeSelectors.title_selector)}"`,
      );
      attrs.push(
        `fmmWebScrapeLinkSelector="${escapeXml(webScrapeSelectors.link_selector)}"`,
      );
      if (webScrapeSelectors.summary_selector) {
        attrs.push(
          `fmmWebScrapeSummarySelector="${escapeXml(webScrapeSelectors.summary_selector)}"`,
        );
      }
      if (webScrapeSelectors.date_selector) {
        attrs.push(
          `fmmWebScrapeDateSelector="${escapeXml(webScrapeSelectors.date_selector)}"`,
        );
      }
    }
  }
  return attrs.join(' ');
}

export type OpmlExportStatusFilter = 'all' | 'active';

export type OpmlExportOptions = {
  status?: OpmlExportStatusFilter;
  category?: string | null;
  uncategorized?: boolean;
  feedIds?: ReadonlyArray<string>;
};

export function exportOpml(options: OpmlExportOptions = {}): string {
  const db = getDb();
  const requestedFeedIds = Array.isArray(options.feedIds)
    ? Array.from(
        new Set(
          options.feedIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean),
        ),
      )
    : null;
  const hasCategoryFilter =
    options.uncategorized === true ||
    (typeof options.category === 'string' &&
      normalizeCategory(options.category) !== '');
  const effectiveStatus: OpmlExportStatusFilter =
    options.status === 'all' || options.status === 'active'
      ? options.status
      : hasCategoryFilter && requestedFeedIds === null
        ? 'active'
        : 'all';

  const whereClauses: string[] = [
    excludeSavedPagesFeedSql(undefined, db),
    excludeWebhookFeedSql(undefined, db),
  ];
  const params: string[] = [];

  if (effectiveStatus === 'active') {
    whereClauses.push(
      "COALESCE(enabled, 0) = 1 AND TRIM(COALESCE(poll_suspended_reason, '')) = ''",
    );
  }

  if (requestedFeedIds !== null) {
    if (requestedFeedIds.length === 0) {
      whereClauses.push('1 = 0');
    } else {
      whereClauses.push(
        `id IN (${requestedFeedIds.map(() => '?').join(', ')})`,
      );
      params.push(...requestedFeedIds);
    }
  }

  const whereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const queriedFeeds = db
    .prepare(
      `SELECT url, title, site_url, description, icon_url, category, source_type,
              source_metadata, enabled, use_proxy, fetch_full_text,
              css_selector, remove_selector, url_rewrite_rules, auth_username, user_agent, open_mode,
              default_sort, dedup_strategy, poll_interval_mins, auto_mark_read_days, max_unread_items, custom_title, block_rules,
              keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules, hide_globally,
              ignore_entry_updates, blogroll_url, poll_suspended_reason, redirected_from_url
       FROM feeds
       ${whereSql}
       ORDER BY category COLLATE NOCASE, title COLLATE NOCASE`,
    )
    .all(...params) as OpmlExportFeedRow[];

  const targetCategory =
    typeof options.category === 'string'
      ? normalizeCategory(options.category)
      : '';
  const feeds = queriedFeeds.filter((feed) => {
    const normalized = normalizeCategory(feed.category);
    if (options.uncategorized === true) {
      return normalized === '';
    }
    if (targetCategory) {
      return normalized.toLowerCase() === targetCategory.toLowerCase();
    }
    return true;
  });

  let xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0" xmlns:frss="https://freshrss.org/opml">
<head><title>Feed Me Maybe Export</title></head>
<body>\n`;

  const categorized = new Map<string, OpmlExportFeedRow[]>();
  const uncategorized: OpmlExportFeedRow[] = [];

  for (const feed of feeds) {
    const category = normalizeCategory(feed.category);
    if (category) {
      let catFeeds = categorized.get(category);
      if (!catFeeds) {
        catFeeds = [];
        categorized.set(category, catFeeds);
      }
      catFeeds.push(feed);
    } else {
      uncategorized.push(feed);
    }
  }

  // Export categorized feeds in groups
  for (const [cat, catFeeds] of categorized) {
    xml += `  <outline text="${escapeXml(cat)}">\n`;
    for (const feed of catFeeds) {
      xml += `    <outline ${renderOutlineAttributes(feed)}/>\n`;
    }
    xml += `  </outline>\n`;
  }

  // Export uncategorized feeds
  for (const feed of uncategorized) {
    xml += `  <outline ${renderOutlineAttributes(feed)}/>\n`;
  }

  xml += '</body>\n</opml>';
  return xml;
}

export class OpmlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpmlValidationError';
  }
}

export interface OpmlOutline {
  text?: string;
  xmlUrl?: string;
  htmlUrl?: string;
  description?: string;
  type?: string;
  category?: string;
  fmmIconUrl?: string;
  fmmUseProxy?: string;
  fmmFetchFullText?: string;
  fmmCssSelector?: string;
  fmmRemoveSelector?: string;
  fmmUrlRewriteRules?: string;
  fmmUserAgent?: string;
  frssUserAgent?: string;
  frssCookie?: string;
  crawler?: string;
  scraperRules?: string;
  rewriteRules?: string;
  urlRewriteRules?: string;
  fmmOpenMode?: string;
  fmmDefaultSort?: string;
  fmmDedupStrategy?: string;
  frssUnicityCriteria?: string;
  fmmEnabled?: string;
  fmmPollIntervalMins?: string;
  fmmAutoMarkReadDays?: string;
  fmmMaxUnreadItems?: string;
  fmmCustomTitle?: string;
  fmmBlockRules?: string;
  fmmKeepRules?: string;
  fmmMarkReadRules?: string;
  fmmAutoSaveRules?: string;
  fmmAutoTagRules?: string;
  fmmHideGlobally?: string;
  fmmIgnoreEntryUpdates?: string;
  ignoreEntryUpdates?: string;
  fmmBlogrollUrl?: string;
  fmmSuspendedReason?: string;
  fmmRedirectedFromUrl?: string;
  fmmAuthUsername?: string;
  fmmSourceType?: string;
  fmmWebScrapeItemSelector?: string;
  fmmWebScrapeTitleSelector?: string;
  fmmWebScrapeLinkSelector?: string;
  fmmWebScrapeSummarySelector?: string;
  fmmWebScrapeDateSelector?: string;
}

export type UpdatedOpmlFeedSummary = {
  id: string;
  enabled: boolean;
  title: string | null;
  category: string;
  openMode: string | null;
};

export type OpmlImportSummary = {
  imported: number;
  added: number;
  updated: number;
  unchanged: number;
  skippedOverflow?: number;
  errors: string[];
  warnings?: string[];
  updatedFeeds: UpdatedOpmlFeedSummary[];
};

export type OpmlImportOptions = {
  selectedFeedUrls?: ReadonlyArray<string>;
  addOnly?: boolean;
  maxAdditions?: number;
  defaultCategory?: string;
};

export type OpmlPreviewFeedEntry = {
  status: 'new' | 'existing';
  url: string;
  displayUrl: string;
  title: string;
  category: string;
  duplicateCount: number;
  existingFeedId?: string;
  existingTitle?: string;
};

export type OpmlPreviewInvalidEntry = {
  status: 'invalid';
  displayUrl: string;
  title: string;
  category: string;
  reason: string;
};

export type OpmlPreviewSummary = {
  total: number;
  newCount: number;
  existingCount: number;
  invalidCount: number;
  duplicateCount: number;
};

export type OpmlPreviewResult = {
  new: OpmlPreviewFeedEntry[];
  existing: OpmlPreviewFeedEntry[];
  invalid: OpmlPreviewInvalidEntry[];
  summary: OpmlPreviewSummary;
};

const XML_NAME_RE = /^[\p{L}_:][\p{L}\p{N}._:-]*/u;
const PREDEFINED_XML_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);

function isXmlWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function readXmlName(src: string, pos: number): string {
  const match = XML_NAME_RE.exec(src.slice(pos));
  return match ? match[0] : '';
}

function validateXmlEntityAt(src: string, pos: number): number {
  const maxEnd = Math.min(src.length, pos + 32);
  const semi = src.indexOf(';', pos + 1);
  if (semi === -1 || semi >= maxEnd) {
    throw new OpmlValidationError(
      'This file is not valid XML and could not be read as OPML. Re-export your subscriptions as an .opml file from your feed reader and try again.',
    );
  }
  const ref = src.slice(pos + 1, semi);
  if (/^#x[0-9a-fA-F]+$/.test(ref)) {
    const cp = Number.parseInt(ref.slice(2), 16);
    if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new OpmlValidationError(
        'This file is not valid XML and could not be read as OPML. Re-export your subscriptions as an .opml file from your feed reader and try again.',
      );
    }
    return semi + 1;
  }
  if (/^#[0-9]+$/.test(ref)) {
    const cp = Number.parseInt(ref.slice(1), 10);
    if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new OpmlValidationError(
        'This file is not valid XML and could not be read as OPML. Re-export your subscriptions as an .opml file from your feed reader and try again.',
      );
    }
    return semi + 1;
  }
  if (!PREDEFINED_XML_ENTITIES.has(ref)) {
    throw new OpmlValidationError(
      'This file is not valid XML and could not be read as OPML. Re-export your subscriptions as an .opml file from your feed reader and try again.',
    );
  }
  return semi + 1;
}

function skipDoctypeDeclaration(src: string, start: number): number {
  let pos = start;
  let bracketDepth = 0;
  let quote: string | null = null;
  while (pos < src.length) {
    const ch = src[pos];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      if (bracketDepth === 0) return -1;
      bracketDepth -= 1;
    } else if (ch === '>' && bracketDepth === 0) {
      return pos + 1;
    }
    pos += 1;
  }
  return -1;
}

function classifyNonOpmlDocument(trimmed: string): void {
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown> | null;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        ((typeof parsed.version === 'string' &&
          parsed.version.toLowerCase().includes('jsonfeed')) ||
          Array.isArray(parsed.items))
      ) {
        throw new OpmlValidationError(
          'This file is a single JSON Feed rather than an OPML subscription list. Use Add feed to subscribe to an individual feed URL, or upload an .opml export file.',
        );
      }
    } catch (err) {
      if (err instanceof OpmlValidationError) throw err;
    }
    throw new OpmlValidationError(
      'This file is JSON, not an OPML XML document. Export an .opml subscription list from your feed reader and try again.',
    );
  }

  let pos = 0;
  while (pos < trimmed.length) {
    while (pos < trimmed.length && isXmlWhitespace(trimmed[pos])) pos += 1;
    if (trimmed.startsWith('<?', pos)) {
      const end = trimmed.indexOf('?>', pos + 2);
      if (end === -1) break;
      pos = end + 2;
      continue;
    }
    if (trimmed.startsWith('<!--', pos)) {
      const end = trimmed.indexOf('-->', pos + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(trimmed.slice(pos, pos + 10))) {
      if (/^<!doctype\s+html\b/i.test(trimmed.slice(pos, pos + 32))) {
        throw new OpmlValidationError(
          'This file is an HTML web page, not an OPML subscription list. Export an .opml file from your feed reader, or paste the site URL into Add feed.',
        );
      }
      const nextPos = skipDoctypeDeclaration(trimmed, pos + 9);
      if (nextPos === -1) break;
      pos = nextPos;
      continue;
    }
    break;
  }

  if (trimmed[pos] === '<' && trimmed[pos + 1] !== '/') {
    const firstTag = readXmlName(trimmed, pos + 1).toLowerCase();
    if (firstTag === 'html') {
      throw new OpmlValidationError(
        'This file is an HTML web page, not an OPML subscription list. Export an .opml file from your feed reader, or paste the site URL into Add feed.',
      );
    }
    if (
      firstTag === 'rss' ||
      firstTag === 'feed' ||
      firstTag === 'rdf' ||
      firstTag === 'rdf:rdf' ||
      firstTag === 'channel' ||
      firstTag.endsWith(':feed') ||
      firstTag.endsWith(':rss') ||
      firstTag.endsWith(':rdf')
    ) {
      throw new OpmlValidationError(
        'This file is a single RSS or Atom feed rather than an OPML subscription list. Use Add feed to subscribe to an individual feed URL, or upload an .opml export file.',
      );
    }
  }
}

function assertWellFormedXml(src: string): string {
  const malformed = () =>
    new OpmlValidationError(
      'This file is not valid XML and could not be read as OPML. Re-export your subscriptions as an .opml file from your feed reader and try again.',
    );

  const stack: string[] = [];
  let rootTag: string | null = null;
  let rootClosed = false;
  let seenDoctype = false;
  let i = 0;

  while (i < src.length) {
    if (src[i] !== '<') {
      const nextLt = src.indexOf('<', i);
      const end = nextLt === -1 ? src.length : nextLt;
      const chunk = src.slice(i, end);
      if (stack.length === 0) {
        for (let k = 0; k < chunk.length; k += 1) {
          if (!isXmlWhitespace(chunk[k])) throw malformed();
        }
      } else {
        if (chunk.includes(']]>')) throw malformed();
        let cursor = i;
        while (cursor < end) {
          const amp = src.indexOf('&', cursor);
          if (amp === -1 || amp >= end) break;
          cursor = validateXmlEntityAt(src, amp);
        }
      }
      i = end;
      continue;
    }

    if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      if (end === -1) throw malformed();
      const target = readXmlName(src, i + 2);
      if (!target) throw malformed();
      i = end + 2;
      continue;
    }

    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end === -1) throw malformed();
      if (src.slice(i + 4, end).includes('--')) throw malformed();
      i = end + 3;
      continue;
    }

    if (src.startsWith('<![CDATA[', i)) {
      if (stack.length === 0) throw malformed();
      const end = src.indexOf(']]>', i + 9);
      if (end === -1) throw malformed();
      i = end + 3;
      continue;
    }

    if (/^<!doctype\b/i.test(src.slice(i, i + 10))) {
      if (rootTag !== null || seenDoctype) throw malformed();
      const afterDoctype = i + 9;
      if (afterDoctype >= src.length || !isXmlWhitespace(src[afterDoctype])) {
        throw malformed();
      }
      const nextPos = skipDoctypeDeclaration(src, afterDoctype);
      if (nextPos === -1) throw malformed();
      seenDoctype = true;
      i = nextPos;
      continue;
    }

    if (src.startsWith('<!', i)) {
      throw malformed();
    }

    if (src.startsWith('</', i)) {
      if (stack.length === 0) throw malformed();
      const closeName = readXmlName(src, i + 2);
      if (!closeName) throw malformed();
      let pos = i + 2 + closeName.length;
      while (pos < src.length && isXmlWhitespace(src[pos])) pos += 1;
      if (src[pos] !== '>') throw malformed();
      const expected = stack.pop();
      if (expected !== closeName) throw malformed();
      if (stack.length === 0) rootClosed = true;
      i = pos + 1;
      continue;
    }

    if (rootClosed) throw malformed();
    const tagName = readXmlName(src, i + 1);
    if (!tagName) throw malformed();
    if (rootTag === null) rootTag = tagName;

    let pos = i + 1 + tagName.length;
    const seenAttrs = new Set<string>();
    while (true) {
      let hadWhitespace = false;
      while (pos < src.length && isXmlWhitespace(src[pos])) {
        hadWhitespace = true;
        pos += 1;
      }
      if (pos >= src.length) throw malformed();

      if (src[pos] === '>') {
        stack.push(tagName);
        i = pos + 1;
        break;
      }
      if (src[pos] === '/' && src[pos + 1] === '>') {
        if (stack.length === 0) rootClosed = true;
        i = pos + 2;
        break;
      }

      if (!hadWhitespace) throw malformed();
      const attrName = readXmlName(src, pos);
      if (!attrName) throw malformed();
      if (seenAttrs.has(attrName)) throw malformed();
      seenAttrs.add(attrName);
      pos += attrName.length;

      while (pos < src.length && isXmlWhitespace(src[pos])) pos += 1;
      if (src[pos] !== '=') throw malformed();
      pos += 1;
      while (pos < src.length && isXmlWhitespace(src[pos])) pos += 1;

      const quote = src[pos];
      if (quote !== '"' && quote !== "'") throw malformed();
      pos += 1;

      while (pos < src.length && src[pos] !== quote) {
        if (src[pos] === '&') {
          pos = validateXmlEntityAt(src, pos);
        } else {
          pos += 1;
        }
      }
      if (pos >= src.length) throw malformed();
      pos += 1;
    }
  }

  if (!rootTag || stack.length > 0) {
    throw malformed();
  }
  return rootTag;
}

function escapeDecodedEntityForXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeOpmlXmlChunk(chunk: string): string {
  if (!chunk.includes('&')) return chunk;
  const escapedBare = escapeBareAmpersands(chunk);
  return escapedBare.replace(
    /&(?:#(\d{1,8})|#x([0-9a-fA-F]{1,6})|([a-zA-Z][\w.-]{0,63}));/g,
    (
      match,
      dec: string | undefined,
      hex: string | undefined,
      name: string | undefined,
    ) => {
      if (dec !== undefined || hex !== undefined) {
        return match;
      }
      if (!name) return match;
      if (PREDEFINED_XML_ENTITIES.has(name)) {
        return match;
      }
      const lowerName = name.toLowerCase();
      if (PREDEFINED_XML_ENTITIES.has(lowerName)) {
        return `&${lowerName};`;
      }
      const decoded = decodeHtmlEntities(match);
      if (decoded !== match) {
        return escapeDecodedEntityForXml(decoded);
      }
      return `&amp;${name};`;
    },
  );
}

function normalizeOpmlXml(src: string): string {
  if (!src.includes('&')) return src;

  const out: string[] = [];
  let cursor = 0;
  let i = 0;

  while (i < src.length) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end === -1) break;
      if (i > cursor) out.push(normalizeOpmlXmlChunk(src.slice(cursor, i)));
      out.push(src.slice(i, end + 3));
      i = end + 3;
      cursor = i;
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      if (end === -1) break;
      if (i > cursor) out.push(normalizeOpmlXmlChunk(src.slice(cursor, i)));
      out.push(src.slice(i, end + 3));
      i = end + 3;
      cursor = i;
      continue;
    }
    if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      if (end === -1) break;
      if (i > cursor) out.push(normalizeOpmlXmlChunk(src.slice(cursor, i)));
      out.push(src.slice(i, end + 2));
      i = end + 2;
      cursor = i;
      continue;
    }
    if (/^<!doctype\b/i.test(src.slice(i, i + 10))) {
      const nextPos = skipDoctypeDeclaration(src, i + 9);
      if (nextPos === -1) break;
      if (i > cursor) out.push(normalizeOpmlXmlChunk(src.slice(cursor, i)));
      out.push(src.slice(i, nextPos));
      i = nextPos;
      cursor = i;
      continue;
    }
    i += 1;
  }

  if (cursor === 0) {
    return normalizeOpmlXmlChunk(src);
  }
  if (cursor < src.length) {
    out.push(normalizeOpmlXmlChunk(src.slice(cursor)));
  }
  return out.join('');
}

export function parseOpml(xml: string): OpmlOutline[] {
  const trimmed = xml.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new OpmlValidationError(
      'This OPML file is empty. Export a non-empty .opml subscription list from your feed reader and try again.',
    );
  }

  classifyNonOpmlDocument(trimmed);
  const normalizedXml = normalizeOpmlXml(trimmed);
  const rootTag = assertWellFormedXml(normalizedXml);
  const rootLower = rootTag.toLowerCase();
  if (rootLower !== 'opml' && rootLower !== 'outline') {
    throw new OpmlValidationError(
      'This XML file is not an OPML subscription list (expected an <opml> document). Export an .opml file from your feed reader and try again.',
    );
  }

  const outlines: OpmlOutline[] = [];
  const document = new DOMParser().parseFromString(
    normalizedXml,
    'text/xml',
  ) as unknown as Element;

  if (rootLower === 'opml') {
    const rootElement = Array.from(document.children ?? []).find(
      (el) => el.localName.toLowerCase() === 'opml',
    );
    const hasBody = Boolean(
      rootElement &&
      Array.from(rootElement.children).some(
        (child) => child.localName.toLowerCase() === 'body',
      ),
    );
    if (!hasBody) {
      throw new OpmlValidationError(
        'This OPML file is missing a <body> section. Re-export your subscriptions as an .opml file from your feed reader and try again.',
      );
    }
  }

  function getAttr(element: Element, name: string): string | undefined {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name.toLowerCase() === name.toLowerCase()) {
        return attribute.value;
      }
    }
    return undefined;
  }

  function visit(element: Element, inheritedCategory?: string): void {
    for (const child of Array.from(element.children)) {
      if (child.localName.toLowerCase() !== 'outline') {
        visit(child, inheritedCategory);
        continue;
      }

      const xmlUrl = getAttr(child, 'xmlUrl');
      const text = getAttr(child, 'text') || getAttr(child, 'title');
      const explicitCategory = getAttr(child, 'category');
      const normalizedExplicit =
        explicitCategory !== undefined
          ? normalizeCategory(explicitCategory)
          : undefined;
      const category =
        normalizedExplicit !== undefined
          ? normalizedExplicit !== ''
            ? normalizedExplicit
            : (inheritedCategory ?? '')
          : inheritedCategory;
      const hasOutlineChildren = Array.from(child.children).some(
        (grandChild) => grandChild.localName.toLowerCase() === 'outline',
      );
      if (
        xmlUrl !== undefined &&
        (xmlUrl.trim() !== '' || !hasOutlineChildren)
      ) {
        const description = getAttr(child, 'description');
        const fmmIconUrl = getAttr(child, 'fmmIconUrl');
        const fmmUseProxy = getAttr(child, 'fmmUseProxy');
        const fmmFetchFullText = getAttr(child, 'fmmFetchFullText');
        const fmmCssSelector = getAttr(child, 'fmmCssSelector');
        const fmmRemoveSelector = getAttr(child, 'fmmRemoveSelector');
        const fmmUrlRewriteRules = getAttr(child, 'fmmUrlRewriteRules');
        const fmmUserAgent = getAttr(child, 'fmmUserAgent');
        const frssUserAgent =
          getAttr(child, 'frss:CURLOPT_USERAGENT') ??
          getAttr(child, 'CURLOPT_USERAGENT');
        const frssCookie =
          getAttr(child, 'frss:CURLOPT_COOKIE') ??
          getAttr(child, 'CURLOPT_COOKIE');
        const crawler = getAttr(child, 'crawler');
        const scraperRules =
          getAttr(child, 'scraper_rules') ?? getAttr(child, 'scraperRules');
        const rewriteRules =
          getAttr(child, 'rewrite_rules') ?? getAttr(child, 'rewriteRules');
        const urlRewriteRules =
          getAttr(child, 'url_rewrite_rules') ??
          getAttr(child, 'urlrewrite_rules') ??
          getAttr(child, 'urlRewriteRules');
        const fmmOpenMode = getAttr(child, 'fmmOpenMode');
        const fmmDefaultSort = getAttr(child, 'fmmDefaultSort');
        const fmmDedupStrategy = getAttr(child, 'fmmDedupStrategy');
        const frssUnicityCriteria =
          getAttr(child, 'frss:unicityCriteria') ??
          getAttr(child, 'unicityCriteria');
        const fmmEnabled = getAttr(child, 'fmmEnabled');
        const fmmPollIntervalMins = getAttr(child, 'fmmPollIntervalMins');
        const fmmAutoMarkReadDays = getAttr(child, 'fmmAutoMarkReadDays');
        const fmmMaxUnreadItems = getAttr(child, 'fmmMaxUnreadItems');
        const fmmCustomTitle = getAttr(child, 'fmmCustomTitle');
        const fmmBlockRules = getAttr(child, 'fmmBlockRules');
        const fmmKeepRules = getAttr(child, 'fmmKeepRules');
        const fmmMarkReadRules = getAttr(child, 'fmmMarkReadRules');
        const fmmAutoSaveRules = getAttr(child, 'fmmAutoSaveRules');
        const fmmAutoTagRules = getAttr(child, 'fmmAutoTagRules');
        const fmmHideGlobally = getAttr(child, 'fmmHideGlobally');
        const fmmIgnoreEntryUpdates = getAttr(child, 'fmmIgnoreEntryUpdates');
        const ignoreEntryUpdates =
          getAttr(child, 'ignore_entry_updates') ??
          getAttr(child, 'ignoreEntryUpdates');
        const fmmBlogrollUrl = getAttr(child, 'fmmBlogrollUrl');
        const fmmSuspendedReason = getAttr(child, 'fmmSuspendedReason');
        const fmmRedirectedFromUrl = getAttr(child, 'fmmRedirectedFromUrl');
        const fmmAuthUsername = getAttr(child, 'fmmAuthUsername');
        const fmmSourceType = getAttr(child, 'fmmSourceType');
        const fmmWebScrapeItemSelector = getAttr(
          child,
          'fmmWebScrapeItemSelector',
        );
        const fmmWebScrapeTitleSelector = getAttr(
          child,
          'fmmWebScrapeTitleSelector',
        );
        const fmmWebScrapeLinkSelector = getAttr(
          child,
          'fmmWebScrapeLinkSelector',
        );
        const fmmWebScrapeSummarySelector = getAttr(
          child,
          'fmmWebScrapeSummarySelector',
        );
        const fmmWebScrapeDateSelector = getAttr(
          child,
          'fmmWebScrapeDateSelector',
        );
        outlines.push({
          text,
          xmlUrl,
          htmlUrl: getAttr(child, 'htmlUrl'),
          type: getAttr(child, 'type'),
          ...(category !== undefined ? { category } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(fmmIconUrl !== undefined ? { fmmIconUrl } : {}),
          ...(fmmUseProxy !== undefined ? { fmmUseProxy } : {}),
          ...(fmmFetchFullText !== undefined ? { fmmFetchFullText } : {}),
          ...(fmmCssSelector !== undefined ? { fmmCssSelector } : {}),
          ...(fmmRemoveSelector !== undefined ? { fmmRemoveSelector } : {}),
          ...(fmmUrlRewriteRules !== undefined ? { fmmUrlRewriteRules } : {}),
          ...(fmmUserAgent !== undefined ? { fmmUserAgent } : {}),
          ...(frssUserAgent !== undefined ? { frssUserAgent } : {}),
          ...(frssCookie !== undefined ? { frssCookie } : {}),
          ...(crawler !== undefined ? { crawler } : {}),
          ...(scraperRules !== undefined ? { scraperRules } : {}),
          ...(rewriteRules !== undefined ? { rewriteRules } : {}),
          ...(urlRewriteRules !== undefined ? { urlRewriteRules } : {}),
          ...(fmmOpenMode !== undefined ? { fmmOpenMode } : {}),
          ...(fmmDefaultSort !== undefined ? { fmmDefaultSort } : {}),
          ...(fmmDedupStrategy !== undefined ? { fmmDedupStrategy } : {}),
          ...(frssUnicityCriteria !== undefined ? { frssUnicityCriteria } : {}),
          ...(fmmEnabled !== undefined ? { fmmEnabled } : {}),
          ...(fmmPollIntervalMins !== undefined ? { fmmPollIntervalMins } : {}),
          ...(fmmAutoMarkReadDays !== undefined ? { fmmAutoMarkReadDays } : {}),
          ...(fmmMaxUnreadItems !== undefined ? { fmmMaxUnreadItems } : {}),
          ...(fmmCustomTitle !== undefined ? { fmmCustomTitle } : {}),
          ...(fmmBlockRules !== undefined ? { fmmBlockRules } : {}),
          ...(fmmKeepRules !== undefined ? { fmmKeepRules } : {}),
          ...(fmmMarkReadRules !== undefined ? { fmmMarkReadRules } : {}),
          ...(fmmAutoSaveRules !== undefined ? { fmmAutoSaveRules } : {}),
          ...(fmmAutoTagRules !== undefined ? { fmmAutoTagRules } : {}),
          ...(fmmHideGlobally !== undefined ? { fmmHideGlobally } : {}),
          ...(fmmIgnoreEntryUpdates !== undefined
            ? { fmmIgnoreEntryUpdates }
            : {}),
          ...(ignoreEntryUpdates !== undefined ? { ignoreEntryUpdates } : {}),
          ...(fmmBlogrollUrl !== undefined ? { fmmBlogrollUrl } : {}),
          ...(fmmSuspendedReason !== undefined ? { fmmSuspendedReason } : {}),
          ...(fmmRedirectedFromUrl !== undefined
            ? { fmmRedirectedFromUrl }
            : {}),
          ...(fmmAuthUsername !== undefined ? { fmmAuthUsername } : {}),
          ...(fmmSourceType !== undefined ? { fmmSourceType } : {}),
          ...(fmmWebScrapeItemSelector !== undefined
            ? { fmmWebScrapeItemSelector }
            : {}),
          ...(fmmWebScrapeTitleSelector !== undefined
            ? { fmmWebScrapeTitleSelector }
            : {}),
          ...(fmmWebScrapeLinkSelector !== undefined
            ? { fmmWebScrapeLinkSelector }
            : {}),
          ...(fmmWebScrapeSummarySelector !== undefined
            ? { fmmWebScrapeSummarySelector }
            : {}),
          ...(fmmWebScrapeDateSelector !== undefined
            ? { fmmWebScrapeDateSelector }
            : {}),
        });
      }

      const normalizedFolder = normalizeCategory(text);
      visit(child, normalizedFolder || inheritedCategory);
    }
  }

  visit(document as unknown as Element);

  if (outlines.length === 0 || outlines.every((o) => !o.xmlUrl?.trim())) {
    throw new OpmlValidationError(
      'No feed subscriptions were found in this OPML file. Choose an .opml export that contains at least one feed outline, or add a feed URL directly.',
    );
  }

  return outlines;
}

function parseOpmlBoolean(
  value: string | undefined,
  defaultValue: boolean,
): number {
  if (value === undefined) return defaultValue ? 1 : 0;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return 1;
  if (normalized === 'false' || normalized === '0') return 0;
  return defaultValue ? 1 : 0;
}

function parseOpmlPollInterval(value: string | undefined): number | null {
  if (value === undefined || !value.trim()) return null;
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) return null;
  return parsed;
}

function parseOpmlAutoMarkReadDays(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isInteger(parsed) ||
    parsed < MIN_AUTO_MARK_READ_DAYS ||
    parsed > MAX_AUTO_MARK_READ_DAYS
  ) {
    return null;
  }
  return parsed;
}

function parseOpmlMaxUnreadItems(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_MAX_UNREAD_ITEMS
  ) {
    return null;
  }
  return parsed;
}

type OpmlSuspendedDirective =
  { kind: 'unset' } | { kind: 'clear' } | { kind: 'set'; reason: string };

function parseOpmlSuspendedReason(
  value: string | undefined,
): OpmlSuspendedDirective {
  if (value === undefined) return { kind: 'unset' };
  const trimmed = value.trim();
  if (!trimmed) return { kind: 'clear' };
  if (isAllowedOpmlSuspendedReason(trimmed)) {
    return { kind: 'set', reason: trimmed };
  }
  return { kind: 'unset' };
}

function parseOpmlRedirectedFromUrl(
  rawValue: string | undefined,
): { kind: 'unset' } | { kind: 'clear' } | { kind: 'set'; url: string } {
  if (rawValue === undefined) return { kind: 'unset' };
  const trimmed = rawValue.trim();
  if (!trimmed) return { kind: 'clear' };
  const normalizedScheme = normalizeExplicitFeedUriOrHandle(trimmed);
  const extracted = extractFeedUrlCredentials(normalizedScheme);
  const parsed = parseHttpXmlUrl(extracted.cleanUrl);
  if (!parsed) return { kind: 'unset' };
  try {
    return {
      kind: 'set',
      url: normalizeFeedUrl(validatePublicUrl(parsed).href),
    };
  } catch {
    return { kind: 'unset' };
  }
}

export function parseMinifluxRemoveSelector(
  rewriteRules: string | undefined,
): string {
  if (!rewriteRules || !rewriteRules.trim()) return '';
  const selectors: string[] = [];
  let i = 0;
  const n = rewriteRules.length;

  while (i < n) {
    const ch = rewriteRules[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < n && rewriteRules[i] !== quote) {
        if (rewriteRules[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }

    const match = /^remove\s*\(/i.exec(rewriteRules.slice(i));
    const prevChar = i > 0 ? rewriteRules[i - 1] : '';
    if (match && !/[A-Za-z0-9_-]/.test(prevChar)) {
      let j = i + match[0].length;
      while (j < n && /\s/.test(rewriteRules[j])) j += 1;
      if (j < n && (rewriteRules[j] === '"' || rewriteRules[j] === "'")) {
        const quote = rewriteRules[j];
        j += 1;
        let arg = '';
        while (j < n && rewriteRules[j] !== quote) {
          if (rewriteRules[j] === '\\' && j + 1 < n) {
            j += 1;
          }
          arg += rewriteRules[j];
          j += 1;
        }
        if (j < n && rewriteRules[j] === quote) {
          j += 1;
          while (j < n && /\s/.test(rewriteRules[j])) j += 1;
          if (j < n && rewriteRules[j] === ')') {
            const validated = validateCssSelector(arg);
            if (validated.valid && validated.normalized) {
              selectors.push(validated.normalized);
            }
            i = j + 1;
            continue;
          }
        }
      } else {
        let depth = 1;
        let arg = '';
        while (j < n && depth > 0) {
          if (rewriteRules[j] === '(') depth += 1;
          else if (rewriteRules[j] === ')') {
            depth -= 1;
            if (depth === 0) break;
          }
          arg += rewriteRules[j];
          j += 1;
        }
        if (depth === 0) {
          const validated = validateCssSelector(arg);
          if (validated.valid && validated.normalized) {
            selectors.push(validated.normalized);
          }
          i = j + 1;
          continue;
        }
      }
    }

    i += 1;
  }

  if (selectors.length === 0) return '';
  const combined = validateCssSelector(selectors.join(', '));
  return combined.valid ? combined.normalized : '';
}

function isFallbackUrlTitle(
  text: string | undefined,
  rawXmlUrl: string,
  normalizedFeedUrl: string,
  storedUrl: string,
  existingUrl: string,
): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const redactedTrimmed = redactUrlCredentials(trimmed);
  if (
    trimmed === rawXmlUrl.trim() ||
    redactedTrimmed === redactUrlCredentials(rawXmlUrl.trim()) ||
    redactedTrimmed === normalizedFeedUrl ||
    redactedTrimmed === storedUrl ||
    redactedTrimmed === existingUrl
  ) {
    return true;
  }
  const httpCandidate = normalizeExplicitFeedUriOrHandle(redactedTrimmed);
  const safe = safeHttpUrl(httpCandidate);
  if (!safe) return false;
  try {
    const normalizedTextUrl = normalizeFeedUrl(safe);
    const stripHttpScheme = (u: string) => u.replace(/^https?:\/\//i, '');
    if (
      normalizedTextUrl === normalizedFeedUrl ||
      normalizedTextUrl === storedUrl ||
      normalizedTextUrl === existingUrl ||
      stripHttpScheme(normalizedTextUrl) ===
        stripHttpScheme(normalizedFeedUrl) ||
      stripHttpScheme(normalizedTextUrl) === stripHttpScheme(storedUrl) ||
      stripHttpScheme(normalizedTextUrl) === stripHttpScheme(existingUrl)
    ) {
      return true;
    }
    if (isRedditUrl(normalizedTextUrl)) {
      const redditNormalized = normalizeRedditUrl(normalizedTextUrl);
      if (redditNormalized?.normalizedUrl === storedUrl) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
function resolveUpdatedHttpUrl(
  rawValue: string | undefined,
  existingUrl: string,
): string {
  if (rawValue === undefined) return existingUrl;
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  const safe = safeHttpUrl(trimmed);
  if (!safe) return existingUrl;
  return trimmed === existingUrl ? existingUrl : safe;
}

type PreloadedOpmlFeedRow = ExistingOpmlFeedRow & {
  _order: number;
};

function isWebScrapeOpmlOutline(
  outline: Pick<OpmlOutline, 'fmmSourceType'>,
): boolean {
  return outline.fmmSourceType?.trim().toLowerCase() === 'web_scrape';
}

function validateOpmlWebScrapeSelectors(outline: OpmlOutline) {
  return validateWebScrapeSelectors({
    item_selector: outline.fmmWebScrapeItemSelector ?? '',
    title_selector: outline.fmmWebScrapeTitleSelector ?? '',
    link_selector: outline.fmmWebScrapeLinkSelector ?? '',
    summary_selector: outline.fmmWebScrapeSummarySelector ?? '',
    date_selector: outline.fmmWebScrapeDateSelector ?? '',
  });
}

type ResolvedOpmlOutlineUrl = {
  extractedCredentials: ReturnType<typeof extractFeedUrlCredentials>;
  feedUrl: string;
  storedUrl: string;
  redditSource: ReturnType<typeof normalizeRedditUrl> | null;
  usernameValidation: Extract<
    ReturnType<typeof validateFeedAuthUsername>,
    { valid: true }
  >;
  passwordValidation: Extract<
    ReturnType<typeof validateFeedAuthPassword>,
    { valid: true }
  >;
  fmmUsernameValidation: Extract<
    ReturnType<typeof validateFeedAuthUsername>,
    { valid: true }
  > | null;
  redirectedFromDirective: ReturnType<typeof parseOpmlRedirectedFromUrl>;
};

function resolveOpmlOutlineUrl(outline: OpmlOutline): ResolvedOpmlOutlineUrl {
  const rawXmlUrl = outline.xmlUrl ?? '';
  const normalizedXmlUrlInput = normalizeExplicitFeedUriOrHandle(rawXmlUrl);
  const extractedCredentials = extractFeedUrlCredentials(normalizedXmlUrlInput);
  const parsedXmlUrl = parseHttpXmlUrl(extractedCredentials.cleanUrl);
  if (!parsedXmlUrl) throw new Error('Feed URL must use http or https');
  const feedUrl = normalizeFeedUrl(validatePublicUrl(parsedXmlUrl).href);

  const usernameValidation = validateFeedAuthUsername(
    extractedCredentials.username,
  );
  if (!usernameValidation.valid) {
    throw new Error(usernameValidation.error);
  }
  const passwordValidation = validateFeedAuthPassword(
    extractedCredentials.password,
  );
  if (!passwordValidation.valid) {
    throw new Error(passwordValidation.error);
  }

  const fmmUsernameValidation =
    outline.fmmAuthUsername !== undefined
      ? validateFeedAuthUsername(outline.fmmAuthUsername)
      : null;
  if (fmmUsernameValidation && !fmmUsernameValidation.valid) {
    throw new Error(fmmUsernameValidation.error);
  }

  const redirectedFromDirective = parseOpmlRedirectedFromUrl(
    outline.fmmRedirectedFromUrl,
  );
  const redditSource =
    !isWebScrapeOpmlOutline(outline) && isRedditUrl(feedUrl)
      ? normalizeRedditUrl(feedUrl)
      : null;
  const storedUrl = redditSource?.normalizedUrl || feedUrl;

  return {
    extractedCredentials,
    feedUrl,
    storedUrl,
    redditSource,
    usernameValidation,
    passwordValidation,
    fmmUsernameValidation,
    redirectedFromDirective,
  };
}

function normalizeOpmlSelectionUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const normalizedInput = normalizeExplicitFeedUriOrHandle(trimmed);
    const extracted = extractFeedUrlCredentials(normalizedInput);
    const parsed = parseHttpXmlUrl(extracted.cleanUrl);
    if (!parsed) return null;
    const feedUrl = normalizeFeedUrl(validatePublicUrl(parsed).href);
    const redditSource = isRedditUrl(feedUrl)
      ? normalizeRedditUrl(feedUrl)
      : null;
    return redditSource?.normalizedUrl || feedUrl;
  } catch {
    return null;
  }
}

function buildSelectedFeedUrlSet(
  selectedFeedUrls: ReadonlyArray<string> | undefined,
): Set<string> | null {
  if (selectedFeedUrls === undefined) return null;
  const set = new Set<string>();
  for (const rawUrl of selectedFeedUrls) {
    if (typeof rawUrl !== 'string') continue;
    const normalized = normalizeOpmlSelectionUrl(rawUrl);
    if (normalized) {
      set.add(normalized);
    }
  }
  return set;
}

function buildExistingOpmlFeedIndex<
  T extends {
    id: string;
    url: string;
    source_type: string | null;
    source_metadata: string | null;
    redirected_from_url: string | null;
    _order: number;
  },
>(preloadedFeeds: T[]) {
  const feedsById = new Map<string, T>();
  const feedIdByUrl = new Map<string, string>();
  const feedIdsByRedirectedFromUrl = new Map<string, Set<string>>();

  const addRedirectedUrl = (
    redirectUrl: string | null | undefined,
    feedId: string,
  ): void => {
    if (typeof redirectUrl === 'string') {
      let ids = feedIdsByRedirectedFromUrl.get(redirectUrl);
      if (!ids) {
        ids = new Set();
        feedIdsByRedirectedFromUrl.set(redirectUrl, ids);
      }
      ids.add(feedId);
    }
  };
  const removeRedirectedUrl = (
    redirectUrl: string | null | undefined,
    feedId: string,
  ): void => {
    if (typeof redirectUrl === 'string') {
      const ids = feedIdsByRedirectedFromUrl.get(redirectUrl);
      if (ids) {
        ids.delete(feedId);
        if (ids.size === 0) {
          feedIdsByRedirectedFromUrl.delete(redirectUrl);
        }
      }
    }
  };
  const firstFeedIdByOrder = (
    ids: Iterable<string> | undefined,
  ): string | null => {
    if (!ids) return null;
    let bestId: string | null = null;
    let bestOrder = Infinity;
    for (const id of ids) {
      const row = feedsById.get(id);
      if (row && row._order < bestOrder) {
        bestOrder = row._order;
        bestId = id;
      }
    }
    return bestId;
  };
  const firstNonRedditFeedIdByOrder = (
    ids: Iterable<string> | undefined,
  ): string | null => {
    if (!ids) return null;
    let bestId: string | null = null;
    let bestOrder = Infinity;
    for (const id of ids) {
      const row = feedsById.get(id);
      if (
        row &&
        (row.source_type ?? 'rss') !== 'reddit' &&
        row._order < bestOrder
      ) {
        bestOrder = row._order;
        bestId = id;
      }
    }
    return bestId;
  };
  const findFeedIdByUrlOrRedirect = (targetUrl: string): string | null => {
    const rawUrlMatchId = feedIdByUrl.get(targetUrl) ?? null;
    const urlMatchRow = rawUrlMatchId
      ? feedsById.get(rawUrlMatchId)
      : undefined;
    const urlMatchId =
      urlMatchRow && (urlMatchRow.source_type ?? 'rss') !== 'reddit'
        ? rawUrlMatchId
        : null;
    const redirectMatchId = firstNonRedditFeedIdByOrder(
      feedIdsByRedirectedFromUrl.get(targetUrl),
    );
    if (urlMatchId && redirectMatchId) {
      const urlOrder = urlMatchRow?._order ?? Infinity;
      const redirectOrder = feedsById.get(redirectMatchId)?._order ?? Infinity;
      return urlOrder <= redirectOrder ? urlMatchId : redirectMatchId;
    }
    return urlMatchId ?? redirectMatchId;
  };

  for (const row of preloadedFeeds) {
    feedsById.set(row.id, row);
    if (!feedIdByUrl.has(row.url)) {
      feedIdByUrl.set(row.url, row.id);
    }
    addRedirectedUrl(row.redirected_from_url, row.id);
  }
  const redditFeedIdByNormalizedUrl =
    indexNormalizedRedditFeeds(preloadedFeeds);

  const findExistingFeedId = (
    resolved: Pick<
      ResolvedOpmlOutlineUrl,
      'redditSource' | 'storedUrl' | 'redirectedFromDirective'
    >,
  ): string | null => {
    return resolved.redditSource
      ? (feedIdByUrl.get(resolved.storedUrl) ??
          redditFeedIdByNormalizedUrl.get(resolved.storedUrl) ??
          null)
      : (feedIdByUrl.get(resolved.storedUrl) ??
          firstFeedIdByOrder(
            feedIdsByRedirectedFromUrl.get(resolved.storedUrl),
          ) ??
          (resolved.redirectedFromDirective.kind === 'set'
            ? findFeedIdByUrlOrRedirect(resolved.redirectedFromDirective.url)
            : null));
  };

  return {
    feedsById,
    feedIdByUrl,
    feedIdsByRedirectedFromUrl,
    redditFeedIdByNormalizedUrl,
    addRedirectedUrl,
    removeRedirectedUrl,
    firstFeedIdByOrder,
    findFeedIdByUrlOrRedirect,
    findExistingFeedId,
  };
}

export function previewOpml(xml: string): OpmlPreviewResult {
  const db = getDb();
  const outlines = parseOpml(xml);

  type PreviewFeedRow = {
    id: string;
    url: string;
    title: string | null;
    source_type: string | null;
    source_metadata: string | null;
    redirected_from_url: string | null;
    _order: number;
  };

  const preloadedFeeds = db
    .prepare(
      `SELECT id, url, title, source_type, source_metadata,
              redirected_from_url, rowid AS _order
       FROM feeds
       ORDER BY rowid ASC`,
    )
    .all() as PreviewFeedRow[];

  const { feedsById, findExistingFeedId } =
    buildExistingOpmlFeedIndex(preloadedFeeds);

  const newEntries: OpmlPreviewFeedEntry[] = [];
  const existingEntries: OpmlPreviewFeedEntry[] = [];
  const invalidEntries: OpmlPreviewInvalidEntry[] = [];
  const seenByNormalizedUrl = new Map<string, OpmlPreviewFeedEntry>();
  let totalDuplicateCount = 0;

  for (const outline of outlines) {
    if (outline.xmlUrl === undefined) continue;
    const rawXmlUrl = outline.xmlUrl;
    const category = normalizeCategory(outline.category);
    const sanitizedOutlineTitle = outline.text
      ? sanitizeOpmlTitle(redactSecrets(redactUrlCredentials(outline.text)))
      : '';
    const redactedRawUrl = rawXmlUrl.trim()
      ? redactSecrets(redactUrlCredentials(rawXmlUrl.trim()))
      : '(missing URL)';

    try {
      const resolved = resolveOpmlOutlineUrl(outline);
      const safeNormalizedUrl = redactUrlCredentials(resolved.storedUrl);

      const alreadySeen = seenByNormalizedUrl.get(safeNormalizedUrl);
      if (alreadySeen) {
        alreadySeen.duplicateCount += 1;
        totalDuplicateCount += 1;
        continue;
      }

      const existingId = findExistingFeedId(resolved);
      const existingRow = existingId ? feedsById.get(existingId) : undefined;

      if (existingRow) {
        const existingTitle = existingRow.title
          ? sanitizeOpmlTitle(
              redactSecrets(redactUrlCredentials(existingRow.title)),
            )
          : '';
        const entry: OpmlPreviewFeedEntry = {
          status: 'existing',
          url: safeNormalizedUrl,
          displayUrl: safeNormalizedUrl,
          title: sanitizedOutlineTitle || existingTitle || safeNormalizedUrl,
          category,
          duplicateCount: 0,
          existingFeedId: existingRow.id,
          ...(existingTitle ? { existingTitle } : {}),
        };
        seenByNormalizedUrl.set(safeNormalizedUrl, entry);
        existingEntries.push(entry);
      } else {
        const entry: OpmlPreviewFeedEntry = {
          status: 'new',
          url: safeNormalizedUrl,
          displayUrl: safeNormalizedUrl,
          title: sanitizedOutlineTitle || safeNormalizedUrl,
          category,
          duplicateCount: 0,
        };
        seenByNormalizedUrl.set(safeNormalizedUrl, entry);
        newEntries.push(entry);
      }
    } catch (err: unknown) {
      const rawMessage =
        err instanceof Error ? err.message : 'Invalid feed URL';
      const safeReason = redactSecrets(redactUrlCredentials(rawMessage));
      invalidEntries.push({
        status: 'invalid',
        displayUrl: redactedRawUrl,
        title: sanitizedOutlineTitle,
        category,
        reason: safeReason,
      });
    }
  }

  return {
    new: newEntries,
    existing: existingEntries,
    invalid: invalidEntries,
    summary: {
      total: newEntries.length + existingEntries.length + invalidEntries.length,
      newCount: newEntries.length,
      existingCount: existingEntries.length,
      invalidCount: invalidEntries.length,
      duplicateCount: totalDuplicateCount,
    },
  };
}

export function importOpml(
  xml: string,
  options: OpmlImportOptions = {},
): OpmlImportSummary {
  const db = getDb();
  const outlines = parseOpml(xml);
  const selectedUrlSet = buildSelectedFeedUrlSet(options.selectedFeedUrls);
  const addOnly = Boolean(options.addOnly);
  const maxAdditions =
    typeof options.maxAdditions === 'number' &&
    Number.isFinite(options.maxAdditions) &&
    options.maxAdditions >= 0
      ? Math.floor(options.maxAdditions)
      : null;
  const defaultCategory =
    typeof options.defaultCategory === 'string' &&
    options.defaultCategory.trim()
      ? normalizeCategory(options.defaultCategory)
      : '';
  const addedFeedIds = new Set<string>();
  const overflowFeedUrls = new Set<string>();
  const updatedFeedIds = new Set<string>();
  const unchangedFeedIds = new Set<string>();
  const initialExistingFeeds = new Map<string, ExistingOpmlFeedRow>();
  const sawDisableTransition = new Set<string>();
  const netDisabledFeedIds = new Set<string>();
  const lastSuspendedDirectiveByFeed = new Map<string, 'clear' | 'set'>();
  const needsResumeReconcile = new Set<string>();
  const needsResumeReconcileNoFetch = new Set<string>();
  const updatedFeedMap = new Map<string, UpdatedOpmlFeedSummary>();
  let shouldWakePoller = false;
  const errors: string[] = [];
  const warnings: string[] = [];

  type OutlineOutcome =
    | { status: 'skipped'; warnings?: string[] }
    | { status: 'added'; feedId: string; warnings?: string[] }
    | {
        status: 'updated';
        feedId: string;
        initialRow: ExistingOpmlFeedRow;
        disabledStep: boolean;
        suspendedDirective?: 'clear' | 'set';
        warnings?: string[];
      }
    | {
        status: 'unchanged';
        feedId: string;
        initialRow: ExistingOpmlFeedRow;
        suspendedDirective?: 'clear' | 'set';
        warnings?: string[];
      };

  const preloadFeedsStmt = db.prepare(
    `SELECT id, url, title, custom_title, description, site_url, icon_url,
            category, source_type, source_metadata, enabled, use_proxy,
            fetch_full_text, css_selector, auth_username, auth_password,
            cookie_header, custom_headers, user_agent, remove_selector, url_rewrite_rules, open_mode,
            default_sort, dedup_strategy, poll_interval_mins, auto_mark_read_days, max_unread_items, block_rules, keep_rules,
            mark_read_rules, auto_save_rules, auto_tag_rules, hide_globally, ignore_entry_updates, blogroll_url,
            error_count, last_error, last_http_status, last_fetch_status,
            poll_suspended_reason, redirected_from_url, updated_at, rowid AS _order
     FROM feeds
     ORDER BY rowid ASC`,
  );
  const insertFeedStmt = db.prepare(
    `INSERT INTO feeds (
      id, url, title, description, site_url, icon_url, category,
      source_type, source_metadata, enabled, use_proxy,
      fetch_full_text, css_selector, remove_selector, url_rewrite_rules,
      auth_username, auth_password, cookie_header, user_agent,
      open_mode, default_sort, dedup_strategy, custom_title, poll_interval_mins, auto_mark_read_days, max_unread_items,
      block_rules, keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules,
      hide_globally, ignore_entry_updates, blogroll_url, poll_suspended_reason,
      redirected_from_url, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateStmtCache = new Map<string, Database.Statement>();
  const getUpdateFeedStmt = (updatesSql: string): Database.Statement => {
    let stmt = updateStmtCache.get(updatesSql);
    if (!stmt) {
      stmt = db.prepare(`UPDATE feeds SET ${updatesSql} WHERE id = ?`);
      updateStmtCache.set(updatesSql, stmt);
    }
    return stmt;
  };
  const runOutlineWriteTx = db.transaction((fn: () => unknown) => fn());
  const runOutlineWrite = <T>(fn: () => T): T => runOutlineWriteTx(fn) as T;

  const importTx = db.transaction(() => {
    const preloadedFeeds = preloadFeedsStmt.all() as PreloadedOpmlFeedRow[];
    const {
      feedsById,
      feedIdByUrl,
      redditFeedIdByNormalizedUrl,
      addRedirectedUrl,
      removeRedirectedUrl,
      findExistingFeedId,
    } = buildExistingOpmlFeedIndex(preloadedFeeds);
    let nextOrder =
      (preloadedFeeds.length > 0
        ? preloadedFeeds[preloadedFeeds.length - 1]._order
        : 0) + 1;

    for (const outline of outlines) {
      if (outline.xmlUrl === undefined) continue;
      const rawXmlUrl = outline.xmlUrl;
      const rawUrlLabel = rawXmlUrl.trim()
        ? redactUrlCredentials(rawXmlUrl.trim())
        : outline.text
          ? redactUrlCredentials(outline.text)
          : '(missing URL)';
      let isSelected = !selectedUrlSet;
      try {
        const outcome = ((): OutlineOutcome => {
          const resolved = resolveOpmlOutlineUrl(outline);
          const {
            extractedCredentials,
            feedUrl,
            storedUrl,
            redditSource,
            usernameValidation,
            passwordValidation,
            fmmUsernameValidation,
            redirectedFromDirective,
          } = resolved;

          if (selectedUrlSet && !selectedUrlSet.has(storedUrl)) {
            return { status: 'skipped' };
          }
          isSelected = true;

          const suspendedDirective = parseOpmlSuspendedReason(
            outline.fmmSuspendedReason,
          );

          const rawUserAgent = outline.fmmUserAgent ?? outline.frssUserAgent;
          const validatedUserAgent =
            rawUserAgent !== undefined
              ? validateFeedUserAgent(rawUserAgent)
              : null;
          const validatedCookie =
            outline.frssCookie !== undefined
              ? validateFeedCookieHeader(outline.frssCookie)
              : null;

          const existingId = findExistingFeedId(resolved);

          const now = Date.now();
          if (existingId) {
            const existing = feedsById.get(existingId);
            if (!existing) {
              return { status: 'skipped' };
            }

            if (addOnly) {
              return {
                status: 'unchanged',
                feedId: existing.id,
                initialRow: existing,
              };
            }

            const isFullFmmOutline =
              outline.fmmEnabled !== undefined &&
              outline.fmmUseProxy !== undefined &&
              outline.fmmFetchFullText !== undefined &&
              outline.fmmCustomTitle !== undefined;
            const canClearModernFmmFields =
              isFullFmmOutline && outline.fmmHideGlobally !== undefined;

            const existingTitle = existing.title ?? '';
            const existingCustomTitle = existing.custom_title ? 1 : 0;
            let nextCustomTitle = existingCustomTitle;
            let nextTitle = existingTitle;

            const sanitizedOutlineText = sanitizeOpmlTitle(outline.text);
            if (outline.fmmCustomTitle !== undefined) {
              nextCustomTitle =
                parseOpmlBoolean(outline.fmmCustomTitle, false) &&
                Boolean(sanitizedOutlineText.trim())
                  ? 1
                  : 0;
              if (
                sanitizedOutlineText &&
                !(
                  !nextCustomTitle &&
                  isFallbackUrlTitle(
                    outline.text,
                    rawXmlUrl,
                    feedUrl,
                    storedUrl,
                    existing.url,
                  )
                )
              ) {
                nextTitle = sanitizedOutlineText;
              }
            } else if (!existingCustomTitle) {
              nextCustomTitle = 0;
              if (
                sanitizedOutlineText &&
                !isFallbackUrlTitle(
                  outline.text,
                  rawXmlUrl,
                  feedUrl,
                  storedUrl,
                  existing.url,
                )
              ) {
                nextTitle = sanitizedOutlineText;
              }
            }

            const existingDescription = existing.description ?? '';
            const nextDescription =
              outline.description !== undefined
                ? outline.description
                : existingDescription;

            const existingSiteUrl = existing.site_url ?? '';
            const nextSiteUrl = resolveUpdatedHttpUrl(
              outline.htmlUrl,
              existingSiteUrl,
            );

            const existingIconUrl = existing.icon_url ?? '';
            const nextIconUrl = resolveUpdatedHttpUrl(
              outline.fmmIconUrl,
              existingIconUrl,
            );

            const existingCategory = existing.category ?? '';
            const nextCategory =
              outline.category !== undefined
                ? normalizeCategory(outline.category)
                : isFullFmmOutline
                  ? ''
                  : existingCategory;

            const existingEnabled = existing.enabled ? 1 : 0;
            const nextEnabled =
              outline.fmmEnabled !== undefined
                ? parseOpmlBoolean(outline.fmmEnabled, Boolean(existingEnabled))
                : existingEnabled;

            const existingUseProxy = existing.use_proxy ? 1 : 0;
            const nextUseProxy =
              outline.fmmUseProxy !== undefined
                ? parseOpmlBoolean(
                    outline.fmmUseProxy,
                    Boolean(existingUseProxy),
                  )
                : existingUseProxy;

            const existingFetchFullText = existing.fetch_full_text ? 1 : 0;
            const nextFetchFullText =
              outline.fmmFetchFullText !== undefined
                ? parseOpmlBoolean(
                    outline.fmmFetchFullText,
                    Boolean(existingFetchFullText),
                  )
                : outline.crawler !== undefined
                  ? parseOpmlBoolean(
                      outline.crawler,
                      Boolean(existingFetchFullText),
                    )
                  : existingFetchFullText;

            const existingCssSelector = existing.css_selector ?? '';
            const rawCssSelector =
              outline.fmmCssSelector ?? outline.scraperRules;
            let nextCssSelector = existingCssSelector;
            let selectorWarning: string | null = null;
            if (rawCssSelector !== undefined) {
              if (!rawCssSelector.trim()) {
                nextCssSelector = '';
              } else {
                const validated = validateCssSelector(rawCssSelector);
                if (validated.valid) {
                  nextCssSelector = validated.normalized;
                } else {
                  nextCssSelector = '';
                  if (
                    outline.fmmCssSelector !== undefined ||
                    Boolean(nextFetchFullText)
                  ) {
                    selectorWarning = `Ignored invalid CSS selector for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${validated.error}`;
                  }
                }
              }
            } else if (isFullFmmOutline) {
              nextCssSelector = '';
            }

            const existingRemoveSelector = existing.remove_selector ?? '';
            let nextRemoveSelector = existingRemoveSelector;
            if (outline.fmmRemoveSelector !== undefined) {
              if (!outline.fmmRemoveSelector.trim()) {
                nextRemoveSelector = '';
              } else {
                const validated = validateCssSelector(
                  outline.fmmRemoveSelector,
                );
                if (validated.valid) {
                  nextRemoveSelector = validated.normalized;
                }
              }
            } else if (outline.rewriteRules !== undefined) {
              if (!outline.rewriteRules.trim()) {
                nextRemoveSelector = '';
              } else {
                const parsedRemove = parseMinifluxRemoveSelector(
                  outline.rewriteRules,
                );
                if (parsedRemove) {
                  nextRemoveSelector = parsedRemove;
                }
              }
            } else if (isFullFmmOutline) {
              nextRemoveSelector = '';
            }

            const existingUrlRewriteRules = existing.url_rewrite_rules ?? '';
            const rawUrlRewriteRules =
              outline.fmmUrlRewriteRules ?? outline.urlRewriteRules;
            let nextUrlRewriteRules = existingUrlRewriteRules;
            let urlRewriteWarning: string | null = null;
            if (rawUrlRewriteRules !== undefined) {
              if (!rawUrlRewriteRules.trim()) {
                nextUrlRewriteRules = '';
              } else {
                const validated = validateUrlRewriteRule(rawUrlRewriteRules);
                if (validated.valid) {
                  nextUrlRewriteRules = validated.normalized;
                } else {
                  urlRewriteWarning = `Ignored invalid URL rewrite rule for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${validated.error}`;
                }
              }
            }

            const existingUserAgent = existing.user_agent ?? '';
            let nextUserAgent = existingUserAgent;
            if (rawUserAgent !== undefined) {
              if (!rawUserAgent.trim()) {
                nextUserAgent = '';
              } else if (validatedUserAgent && validatedUserAgent.valid) {
                nextUserAgent = validatedUserAgent.value;
              }
            } else if (isFullFmmOutline) {
              nextUserAgent = '';
            }

            const existingSuspendedReason =
              existing.poll_suspended_reason?.trim() || null;
            const isRedirectSuspended =
              existingSuspendedReason === 'auth_redirect' ||
              existingSuspendedReason === 'duplicate_redirect';
            const existingRedirectedFromUrl =
              existing.redirected_from_url?.trim() || null;
            const existingPendingRedirectUrl = isRedirectSuspended
              ? extractSuspendedRedirectTargetUrl(
                  existing.last_error,
                  existing.source_metadata,
                )
              : null;
            const hasForwardRedirectEvidence =
              redirectedFromDirective.kind === 'set' &&
              (redirectedFromDirective.url === existing.url ||
                (existingRedirectedFromUrl !== null &&
                  redirectedFromDirective.url === existingRedirectedFromUrl &&
                  existingPendingRedirectUrl !== null &&
                  storedUrl === existingPendingRedirectUrl));
            const isForwardUrlMigration =
              !redditSource &&
              (existing.source_type ?? 'rss') !== 'reddit' &&
              storedUrl !== existing.url &&
              storedUrl !== existingRedirectedFromUrl &&
              hasForwardRedirectEvidence;
            const collidingFeedId = feedIdByUrl.get(storedUrl);
            const canAdvanceUrl =
              !collidingFeedId || collidingFeedId === existing.id;
            const nextUrl =
              isForwardUrlMigration && canAdvanceUrl ? storedUrl : existing.url;
            const urlChanged = nextUrl !== existing.url;
            const urlCrossedOrigin =
              urlChanged && !isSameFeedAuthScope(nextUrl, existing.url);
            const outlineTargetsActiveUrl =
              Boolean(redditSource) || nextUrl === storedUrl;

            const sameOriginTargetScope = isSameFeedAuthScope(
              nextUrl,
              storedUrl,
            );
            const allowOutlineCredentials =
              sameOriginTargetScope && outlineTargetsActiveUrl;
            const existingAuthUsername = existing.auth_username ?? '';
            const nextAuthUsername = urlCrossedOrigin
              ? extractedCredentials.hadEmbeddedCredentials
                ? usernameValidation.value
                : fmmUsernameValidation !== null
                  ? fmmUsernameValidation.value
                  : ''
              : allowOutlineCredentials
                ? extractedCredentials.hadEmbeddedCredentials
                  ? usernameValidation.value
                  : fmmUsernameValidation !== null
                    ? fmmUsernameValidation.value
                    : existingAuthUsername
                : existingAuthUsername;

            const existingAuthPassword = existing.auth_password ?? '';
            let nextAuthPassword = urlCrossedOrigin ? '' : existingAuthPassword;
            if (
              allowOutlineCredentials &&
              extractedCredentials.hadEmbeddedCredentials &&
              passwordValidation.value &&
              (urlCrossedOrigin ||
                passwordValidation.value !==
                  safeRevealSecretForCompare(existing.auth_password))
            ) {
              nextAuthPassword = protectFeedSecret(passwordValidation.value);
            }

            const existingCookieHeader = existing.cookie_header ?? '';
            let nextCookieHeader = urlCrossedOrigin ? '' : existingCookieHeader;
            if (
              allowOutlineCredentials &&
              validatedCookie &&
              validatedCookie.valid &&
              validatedCookie.value &&
              (urlCrossedOrigin ||
                validatedCookie.value !==
                  safeRevealSecretForCompare(existing.cookie_header))
            ) {
              nextCookieHeader = protectFeedSecret(validatedCookie.value);
            }

            const existingCustomHeaders = existing.custom_headers ?? '';
            let nextCustomHeaders = urlCrossedOrigin
              ? ''
              : existingCustomHeaders;
            // Imported Basic Auth replaces a stored Authorization header; keeping
            // both would make every later edit of the feed fail validation.
            if (nextCustomHeaders && (nextAuthUsername || nextAuthPassword)) {
              const stored = revealFeedCustomHeaders(nextCustomHeaders);
              if (stored && hasCustomAuthorizationHeader(stored)) {
                nextCustomHeaders = protectFeedCustomHeaders(
                  Object.fromEntries(
                    Object.entries(stored).filter(
                      ([name]) => name.toLowerCase() !== 'authorization',
                    ),
                  ),
                );
              }
            }

            const nextSecrets =
              nextAuthPassword || nextCookieHeader || nextCustomHeaders
                ? inspectStoredFeedSecrets({
                    auth_password: nextAuthPassword,
                    cookie_header: nextCookieHeader,
                    custom_headers: nextCustomHeaders,
                  })
                : null;
            const nextUnreadableError = nextSecrets?.unreadableError ?? null;
            const nextHasUnreadableSecret = Boolean(
              nextSecrets?.hasUnreadableSecret,
            );
            const secretsClearedOrReplaced =
              !nextHasUnreadableSecret &&
              (nextAuthPassword !== existingAuthPassword ||
                nextCookieHeader !== existingCookieHeader ||
                nextCustomHeaders !== existingCustomHeaders);

            const existingOpenMode = existing.open_mode ?? null;
            let nextOpenMode = existingOpenMode;
            if (outline.fmmOpenMode !== undefined) {
              const trimmedMode = outline.fmmOpenMode.trim();
              if (!trimmedMode) {
                nextOpenMode = null;
              } else if (isArticleOpenMode(trimmedMode)) {
                nextOpenMode = trimmedMode;
              }
            } else if (isFullFmmOutline) {
              nextOpenMode = null;
            }

            const existingDedupStrategy = normalizeDedupStrategy(
              existing.dedup_strategy,
            );
            const parsedDedupStrategy = parseOpmlDedupStrategy(outline);
            const nextDedupStrategy: DedupStrategy =
              parsedDedupStrategy ?? existingDedupStrategy;

            const existingPollIntervalMins =
              existing.poll_interval_mins ?? null;
            let nextPollIntervalMins = existingPollIntervalMins;
            if (outline.fmmPollIntervalMins !== undefined) {
              if (!outline.fmmPollIntervalMins.trim()) {
                nextPollIntervalMins = null;
              } else {
                const parsedInterval = parseOpmlPollInterval(
                  outline.fmmPollIntervalMins,
                );
                if (parsedInterval !== null) {
                  nextPollIntervalMins = parsedInterval;
                }
              }
            } else if (isFullFmmOutline) {
              nextPollIntervalMins = null;
            }

            const existingAutoMarkReadDays =
              existing.auto_mark_read_days ?? null;
            let nextAutoMarkReadDays = existingAutoMarkReadDays;
            if (outline.fmmAutoMarkReadDays !== undefined) {
              if (!outline.fmmAutoMarkReadDays.trim()) {
                nextAutoMarkReadDays = null;
              } else {
                const parsedAutoMarkReadDays = parseOpmlAutoMarkReadDays(
                  outline.fmmAutoMarkReadDays,
                );
                if (parsedAutoMarkReadDays !== null) {
                  nextAutoMarkReadDays = parsedAutoMarkReadDays;
                }
              }
            }

            const existingMaxUnreadItems =
              existing.max_unread_items != null && existing.max_unread_items > 0
                ? existing.max_unread_items
                : null;
            let nextMaxUnreadItems = existingMaxUnreadItems;
            if (outline.fmmMaxUnreadItems !== undefined) {
              const trimmedMaxUnreadItems = outline.fmmMaxUnreadItems.trim();
              if (!trimmedMaxUnreadItems || trimmedMaxUnreadItems === '0') {
                nextMaxUnreadItems = null;
              } else {
                const parsedMaxUnreadItems = parseOpmlMaxUnreadItems(
                  trimmedMaxUnreadItems,
                );
                if (parsedMaxUnreadItems !== null) {
                  nextMaxUnreadItems = parsedMaxUnreadItems;
                }
              }
            }

            const existingDefaultSort = existing.default_sort ?? null;
            let nextDefaultSort = existingDefaultSort;
            let defaultSortWarning: string | null = null;
            if (outline.fmmDefaultSort !== undefined) {
              const trimmedDefaultSort = outline.fmmDefaultSort.trim();
              if (!trimmedDefaultSort) {
                nextDefaultSort = null;
              } else if (isArticleSort(trimmedDefaultSort)) {
                nextDefaultSort = trimmedDefaultSort;
              } else {
                defaultSortWarning = `Ignored invalid default sort for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${trimmedDefaultSort}`;
              }
            }

            const existingHideGlobally = existing.hide_globally ? 1 : 0;
            const nextHideGlobally =
              outline.fmmHideGlobally !== undefined
                ? parseOpmlBoolean(
                    outline.fmmHideGlobally,
                    Boolean(existingHideGlobally),
                  )
                : existingHideGlobally;

            const existingIgnoreEntryUpdates = existing.ignore_entry_updates
              ? 1
              : 0;
            const nextIgnoreEntryUpdates =
              outline.fmmIgnoreEntryUpdates !== undefined
                ? parseOpmlBoolean(
                    outline.fmmIgnoreEntryUpdates,
                    Boolean(existingIgnoreEntryUpdates),
                  )
                : outline.ignoreEntryUpdates !== undefined
                  ? parseOpmlBoolean(
                      outline.ignoreEntryUpdates,
                      Boolean(existingIgnoreEntryUpdates),
                    )
                  : existingIgnoreEntryUpdates;

            const existingBlockRules = existing.block_rules ?? '';
            const existingKeepRules = existing.keep_rules ?? '';
            const existingMarkReadRules = existing.mark_read_rules ?? '';
            const existingAutoSaveRules = existing.auto_save_rules ?? '';
            const existingAutoTagRules = existing.auto_tag_rules ?? '';
            let nextBlockRules = existingBlockRules;
            let nextKeepRules = existingKeepRules;
            let nextMarkReadRules = existingMarkReadRules;
            let nextAutoSaveRules = existingAutoSaveRules;
            let nextAutoTagRules = existingAutoTagRules;
            let filterRulesWarning: string | null = null;
            const filterRulesBody: Record<string, unknown> = {};
            if (outline.fmmBlockRules !== undefined) {
              filterRulesBody.block_rules = outline.fmmBlockRules;
            } else if (canClearModernFmmFields) {
              filterRulesBody.block_rules = '';
            }
            if (outline.fmmKeepRules !== undefined) {
              filterRulesBody.keep_rules = outline.fmmKeepRules;
            } else if (canClearModernFmmFields) {
              filterRulesBody.keep_rules = '';
            }
            if (outline.fmmMarkReadRules !== undefined) {
              filterRulesBody.mark_read_rules = outline.fmmMarkReadRules;
            }
            if (outline.fmmAutoSaveRules !== undefined) {
              filterRulesBody.auto_save_rules = outline.fmmAutoSaveRules;
            }
            if (outline.fmmAutoTagRules !== undefined) {
              filterRulesBody.auto_tag_rules = outline.fmmAutoTagRules;
            }
            if (
              filterRulesBody.block_rules !== undefined ||
              filterRulesBody.keep_rules !== undefined ||
              filterRulesBody.mark_read_rules !== undefined ||
              filterRulesBody.auto_save_rules !== undefined ||
              filterRulesBody.auto_tag_rules !== undefined
            ) {
              const parsedFilterRules = parseFeedFilterRulesFields(
                filterRulesBody,
                {
                  blockRules: existingBlockRules,
                  keepRules: existingKeepRules,
                  markReadRules: existingMarkReadRules,
                  autoSaveRules: existingAutoSaveRules,
                  autoTagRules: existingAutoTagRules,
                },
              );
              if (parsedFilterRules.valid) {
                nextBlockRules = parsedFilterRules.blockRules;
                nextKeepRules = parsedFilterRules.keepRules;
                nextMarkReadRules = parsedFilterRules.markReadRules;
                nextAutoSaveRules = parsedFilterRules.autoSaveRules;
                nextAutoTagRules = parsedFilterRules.autoTagRules;
              } else {
                filterRulesWarning = `Ignored invalid filter rules for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${parsedFilterRules.error}`;
              }
            }

            const existingBlogrollUrl = existing.blogroll_url?.trim() || null;
            let nextBlogrollUrl = existingBlogrollUrl;
            if (outline.fmmBlogrollUrl !== undefined) {
              if (!outline.fmmBlogrollUrl.trim()) {
                nextBlogrollUrl = null;
              } else {
                const normalizedBlogrollUrl = normalizePublicBlogrollUrl(
                  outline.fmmBlogrollUrl,
                );
                if (normalizedBlogrollUrl) {
                  nextBlogrollUrl = normalizedBlogrollUrl;
                }
              }
            } else if (canClearModernFmmFields) {
              nextBlogrollUrl = null;
            }

            const outlineWarnings = [
              selectorWarning,
              urlRewriteWarning,
              defaultSortWarning,
              filterRulesWarning,
            ].filter((w): w is string => Boolean(w));

            const existingSourceType = existing.source_type ?? 'rss';
            let nextSourceType = existingSourceType;
            const existingSourceMetadata = existing.source_metadata ?? '{}';
            let nextWebScrapeSelectors: ReturnType<
              typeof parseWebScrapeSourceMetadata
            > = null;
            if (isWebScrapeOpmlOutline(outline)) {
              const webScrapeValidation =
                validateOpmlWebScrapeSelectors(outline);
              if (webScrapeValidation.valid) {
                nextSourceType = 'web_scrape';
                nextWebScrapeSelectors = webScrapeValidation.selectors;
              } else {
                outlineWarnings.push(
                  `Ignored invalid web scrape selectors for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${webScrapeValidation.error}`,
                );
              }
            }
            const sourceTypeChanged = nextSourceType !== existingSourceType;
            const webScrapeConfigChanged =
              nextWebScrapeSelectors !== null &&
              (sourceTypeChanged ||
                JSON.stringify(
                  parseWebScrapeSourceMetadata(existingSourceMetadata),
                ) !== JSON.stringify(nextWebScrapeSelectors));

            const authOrHeadersChanged =
              nextAuthUsername !== existingAuthUsername ||
              nextAuthPassword !== existingAuthPassword ||
              nextCookieHeader !== existingCookieHeader ||
              nextCustomHeaders !== existingCustomHeaders ||
              nextUserAgent !== existingUserAgent;
            const useProxyChanged = nextUseProxy !== existingUseProxy;
            const canRecoverWebScrapeSelectors =
              webScrapeConfigChanged &&
              !isRedirectSuspended &&
              existingSuspendedReason !== 'gone_410';

            const canAutoClearExistingSuspension =
              !existingSuspendedReason ||
              isAllowedOpmlSuspendedReason(existingSuspendedReason) ||
              (existingSuspendedReason ===
                CREDENTIALS_UNREADABLE_SUSPENDED_REASON &&
                !nextHasUnreadableSecret);
            const applicableSuspendedDirective: OpmlSuspendedDirective =
              suspendedDirective.kind === 'set' && !outlineTargetsActiveUrl
                ? { kind: 'unset' }
                : suspendedDirective;
            const effectiveSuspendedDirective: OpmlSuspendedDirective =
              applicableSuspendedDirective.kind !== 'unset'
                ? applicableSuspendedDirective
                : (isFullFmmOutline &&
                      outlineTargetsActiveUrl &&
                      outline.fmmSuspendedReason === undefined &&
                      canAutoClearExistingSuspension) ||
                    (urlChanged && canAutoClearExistingSuspension) ||
                    (existingSuspendedReason ===
                      CREDENTIALS_UNREADABLE_SUSPENDED_REASON &&
                      secretsClearedOrReplaced) ||
                    (Boolean(nextEnabled) &&
                      canAutoClearExistingSuspension &&
                      !isRedirectSuspended &&
                      (authOrHeadersChanged ||
                        useProxyChanged ||
                        canRecoverWebScrapeSelectors))
                  ? { kind: 'clear' }
                  : { kind: 'unset' };

            let nextSuspendedReason = existingSuspendedReason;
            if (effectiveSuspendedDirective.kind === 'clear') {
              nextSuspendedReason = null;
            } else if (effectiveSuspendedDirective.kind === 'set') {
              nextSuspendedReason = effectiveSuspendedDirective.reason;
            } else if (!existingEnabled && Boolean(nextEnabled)) {
              nextSuspendedReason = null;
            }

            const clampUnreadableSuspension = Boolean(
              nextUnreadableError &&
              (Boolean(nextEnabled) ||
                existingSuspendedReason ===
                  CREDENTIALS_UNREADABLE_SUSPENDED_REASON),
            );
            if (clampUnreadableSuspension) {
              nextSuspendedReason = CREDENTIALS_UNREADABLE_SUSPENDED_REASON;
            }

            let nextRedirectedFromUrl = existingRedirectedFromUrl;
            if (urlChanged) {
              const earliestOriginUrl =
                existingRedirectedFromUrl ||
                (redirectedFromDirective.kind === 'set'
                  ? redirectedFromDirective.url
                  : null) ||
                existing.url;
              nextRedirectedFromUrl =
                earliestOriginUrl === nextUrl ? null : earliestOriginUrl;
            } else if (outlineTargetsActiveUrl) {
              if (redirectedFromDirective.kind === 'clear') {
                nextRedirectedFromUrl = null;
              } else if (redirectedFromDirective.kind === 'set') {
                nextRedirectedFromUrl =
                  redirectedFromDirective.url === nextUrl
                    ? null
                    : redirectedFromDirective.url;
              }
            } else if (
              redirectedFromDirective.kind === 'set' &&
              (!existingRedirectedFromUrl ||
                existingRedirectedFromUrl === storedUrl) &&
              redirectedFromDirective.url !== nextUrl
            ) {
              nextRedirectedFromUrl = redirectedFromDirective.url;
            }

            const shouldClearPendingRedirect =
              !clampUnreadableSuspension &&
              (urlChanged ||
                (nextSuspendedReason === null &&
                  existingSuspendedReason !== null)) &&
              extractPendingRedirectUrlFromMetadata(existingSourceMetadata) !==
                null;
            const shouldClearBackfillExhausted =
              (urlChanged || sourceTypeChanged) &&
              isBackfillExhaustedInMetadata(existingSourceMetadata);
            let baseSourceMetadata = shouldClearPendingRedirect
              ? clearPendingRedirectMetadata(existingSourceMetadata)
              : existingSourceMetadata;
            if (shouldClearBackfillExhausted) {
              baseSourceMetadata =
                clearBackfillExhaustedMetadata(baseSourceMetadata);
            }
            const nextSourceMetadata = nextWebScrapeSelectors
              ? mergeWebScrapeSourceMetadata(
                  baseSourceMetadata,
                  nextWebScrapeSelectors,
                )
              : baseSourceMetadata;

            const updates: string[] = [];
            const values: Array<string | number | null> = [];

            if (urlChanged) {
              updates.push(
                'url = ?',
                'etag = NULL',
                'last_modified_header = NULL',
                'next_page_url = NULL',
                'next_page_offset = 0',
                'fetch_count_since_change = 0',
              );
              values.push(nextUrl);
            }
            if (sourceTypeChanged) {
              updates.push('source_type = ?');
              values.push(nextSourceType);
              if (!urlChanged) {
                updates.push(
                  'etag = NULL',
                  'last_modified_header = NULL',
                  'next_page_url = NULL',
                  'next_page_offset = 0',
                );
              }
            }
            if (nextSourceMetadata !== existingSourceMetadata) {
              updates.push('source_metadata = ?');
              values.push(nextSourceMetadata);
            }
            if (nextTitle !== existingTitle) {
              updates.push('title = ?');
              values.push(nextTitle);
            }
            if (nextCustomTitle !== existingCustomTitle) {
              updates.push('custom_title = ?');
              values.push(nextCustomTitle);
            }
            if (nextDescription !== existingDescription) {
              updates.push('description = ?');
              values.push(nextDescription);
            }
            if (nextSiteUrl !== existingSiteUrl) {
              updates.push('site_url = ?');
              values.push(nextSiteUrl);
            }
            if (nextIconUrl !== existingIconUrl) {
              updates.push('icon_url = ?');
              values.push(nextIconUrl);
            }
            if (nextCategory !== existingCategory) {
              updates.push('category = ?');
              values.push(nextCategory);
            }
            if (nextEnabled !== existingEnabled) {
              updates.push('enabled = ?');
              values.push(nextEnabled);
            }
            if (nextUseProxy !== existingUseProxy) {
              updates.push('use_proxy = ?');
              values.push(nextUseProxy);
            }
            if (nextFetchFullText !== existingFetchFullText) {
              updates.push('fetch_full_text = ?');
              values.push(nextFetchFullText);
            }
            if (nextCssSelector !== existingCssSelector) {
              updates.push('css_selector = ?');
              values.push(nextCssSelector);
            }
            if (nextRemoveSelector !== existingRemoveSelector) {
              updates.push('remove_selector = ?');
              values.push(nextRemoveSelector);
            }
            if (nextUrlRewriteRules !== existingUrlRewriteRules) {
              updates.push('url_rewrite_rules = ?');
              values.push(nextUrlRewriteRules);
            }
            if (nextAuthUsername !== existingAuthUsername) {
              updates.push('auth_username = ?');
              values.push(nextAuthUsername);
            }
            if (nextAuthPassword !== existingAuthPassword) {
              updates.push('auth_password = ?');
              values.push(nextAuthPassword);
            }
            if (nextCookieHeader !== existingCookieHeader) {
              updates.push('cookie_header = ?');
              values.push(nextCookieHeader);
            }
            if (nextCustomHeaders !== existingCustomHeaders) {
              updates.push('custom_headers = ?');
              values.push(nextCustomHeaders);
            }
            if (nextUserAgent !== existingUserAgent) {
              updates.push('user_agent = ?');
              values.push(nextUserAgent);
            }
            if (nextOpenMode !== existingOpenMode) {
              updates.push('open_mode = ?');
              values.push(nextOpenMode);
            }
            if (nextDefaultSort !== existingDefaultSort) {
              updates.push('default_sort = ?');
              values.push(nextDefaultSort);
            }
            if (nextDedupStrategy !== existingDedupStrategy) {
              updates.push('dedup_strategy = ?');
              values.push(nextDedupStrategy);
            }
            if (nextPollIntervalMins !== existingPollIntervalMins) {
              updates.push('poll_interval_mins = ?');
              values.push(nextPollIntervalMins);
            }
            if (nextAutoMarkReadDays !== existingAutoMarkReadDays) {
              updates.push('auto_mark_read_days = ?');
              values.push(nextAutoMarkReadDays);
            }
            if (nextMaxUnreadItems !== existingMaxUnreadItems) {
              updates.push('max_unread_items = ?');
              values.push(nextMaxUnreadItems);
            }
            if (nextBlockRules !== existingBlockRules) {
              updates.push('block_rules = ?');
              values.push(nextBlockRules);
            }
            if (nextKeepRules !== existingKeepRules) {
              updates.push('keep_rules = ?');
              values.push(nextKeepRules);
            }
            if (nextMarkReadRules !== existingMarkReadRules) {
              updates.push('mark_read_rules = ?');
              values.push(nextMarkReadRules);
            }
            if (nextAutoSaveRules !== existingAutoSaveRules) {
              updates.push('auto_save_rules = ?');
              values.push(nextAutoSaveRules);
            }
            if (nextAutoTagRules !== existingAutoTagRules) {
              updates.push('auto_tag_rules = ?');
              values.push(nextAutoTagRules);
            }
            if (nextHideGlobally !== existingHideGlobally) {
              updates.push('hide_globally = ?');
              values.push(nextHideGlobally);
            }
            if (nextIgnoreEntryUpdates !== existingIgnoreEntryUpdates) {
              updates.push('ignore_entry_updates = ?');
              values.push(nextIgnoreEntryUpdates);
            }
            if (nextBlogrollUrl !== existingBlogrollUrl) {
              updates.push('blogroll_url = ?');
              values.push(nextBlogrollUrl);
            }

            let nextErrorCount = existing.error_count ?? 0;
            let nextLastError = existing.last_error;
            let nextLastHttpStatus = existing.last_http_status;
            let nextLastFetchStatus = existing.last_fetch_status;

            if (clampUnreadableSuspension && nextUnreadableError) {
              const clampedErrorCount =
                !existingEnabled && Boolean(nextEnabled) ? 0 : nextErrorCount;
              if (nextSuspendedReason !== existingSuspendedReason) {
                updates.push('poll_suspended_reason = ?');
                values.push(nextSuspendedReason);
              }
              if (clampedErrorCount !== nextErrorCount) {
                updates.push('error_count = ?');
                values.push(clampedErrorCount);
                nextErrorCount = clampedErrorCount;
              }
              if (nextLastError !== nextUnreadableError) {
                updates.push('last_error = ?');
                values.push(nextUnreadableError);
                nextLastError = nextUnreadableError;
              }
              if (nextLastHttpStatus !== null) {
                updates.push('last_http_status = NULL');
                nextLastHttpStatus = null;
              }
              if (nextLastFetchStatus !== 'error') {
                updates.push("last_fetch_status = 'error'");
                nextLastFetchStatus = 'error';
              }
            } else if (nextSuspendedReason !== existingSuspendedReason) {
              updates.push('poll_suspended_reason = ?');
              values.push(nextSuspendedReason);
              if (nextSuspendedReason === null) {
                updates.push(
                  'error_count = 0',
                  'last_error = NULL',
                  'last_http_status = NULL',
                  "last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END",
                );
                nextErrorCount = 0;
                nextLastError = null;
                nextLastHttpStatus = null;
                nextLastFetchStatus =
                  nextLastFetchStatus === 'error'
                    ? 'never'
                    : nextLastFetchStatus;
              }
            }
            if (nextRedirectedFromUrl !== existingRedirectedFromUrl) {
              updates.push('redirected_from_url = ?');
              values.push(nextRedirectedFromUrl);
            }

            const suspendedOutcomeDirective: 'clear' | 'set' | undefined =
              clampUnreadableSuspension
                ? 'set'
                : effectiveSuspendedDirective.kind !== 'unset'
                  ? effectiveSuspendedDirective.kind
                  : undefined;

            if (updates.length === 0) {
              return {
                status: 'unchanged',
                feedId: existing.id,
                initialRow: existing,
                suspendedDirective: suspendedOutcomeDirective,
                warnings: outlineWarnings,
              };
            }

            const disabledStep = Boolean(existingEnabled) && !nextEnabled;
            updates.push('updated_at = ?');
            values.push(now, existing.id);

            const updateStmt = getUpdateFeedStmt(updates.join(', '));
            const result = runOutlineWrite(() => updateStmt.run(...values));
            if (!result.changes) {
              return {
                status: 'unchanged',
                feedId: existing.id,
                initialRow: existing,
                suspendedDirective: suspendedOutcomeDirective,
                warnings: outlineWarnings,
              };
            }

            if (urlChanged) {
              if (feedIdByUrl.get(existing.url) === existing.id) {
                feedIdByUrl.delete(existing.url);
              }
              feedIdByUrl.set(nextUrl, existing.id);
            }
            if (nextRedirectedFromUrl !== existing.redirected_from_url) {
              removeRedirectedUrl(existing.redirected_from_url, existing.id);
              addRedirectedUrl(nextRedirectedFromUrl, existing.id);
            }
            feedsById.set(existing.id, {
              ...existing,
              url: nextUrl,
              source_type: nextSourceType,
              source_metadata: nextSourceMetadata,
              title: nextTitle,
              custom_title: nextCustomTitle,
              description: nextDescription,
              site_url: nextSiteUrl,
              icon_url: nextIconUrl,
              category: nextCategory,
              enabled: nextEnabled,
              use_proxy: nextUseProxy,
              fetch_full_text: nextFetchFullText,
              css_selector: nextCssSelector,
              remove_selector: nextRemoveSelector,
              url_rewrite_rules: nextUrlRewriteRules,
              auth_username: nextAuthUsername,
              auth_password: nextAuthPassword,
              cookie_header: nextCookieHeader,
              custom_headers: nextCustomHeaders,
              user_agent: nextUserAgent,
              open_mode: nextOpenMode,
              default_sort: nextDefaultSort,
              dedup_strategy: nextDedupStrategy,
              poll_interval_mins: nextPollIntervalMins,
              auto_mark_read_days: nextAutoMarkReadDays,
              max_unread_items: nextMaxUnreadItems,
              block_rules: nextBlockRules,
              keep_rules: nextKeepRules,
              mark_read_rules: nextMarkReadRules,
              auto_save_rules: nextAutoSaveRules,
              auto_tag_rules: nextAutoTagRules,
              hide_globally: nextHideGlobally,
              ignore_entry_updates: nextIgnoreEntryUpdates,
              blogroll_url: nextBlogrollUrl,
              error_count: nextErrorCount,
              last_error: nextLastError,
              last_http_status: nextLastHttpStatus,
              last_fetch_status: nextLastFetchStatus,
              poll_suspended_reason: nextSuspendedReason,
              redirected_from_url: nextRedirectedFromUrl,
              updated_at: now,
            });

            return {
              status: 'updated',
              feedId: existing.id,
              initialRow: existing,
              disabledStep,
              suspendedDirective: suspendedOutcomeDirective,
              warnings: outlineWarnings,
            };
          }

          if (maxAdditions !== null && addedFeedIds.size >= maxAdditions) {
            overflowFeedUrls.add(storedUrl);
            return { status: 'skipped' };
          }

          const id = crypto.randomUUID();
          const enabled = parseOpmlBoolean(outline.fmmEnabled, true);
          const useProxy = parseOpmlBoolean(outline.fmmUseProxy, false);
          const fetchFullText =
            outline.fmmFetchFullText !== undefined
              ? parseOpmlBoolean(outline.fmmFetchFullText, false)
              : parseOpmlBoolean(outline.crawler, false);
          const rawCssSelector = outline.fmmCssSelector ?? outline.scraperRules;
          const validatedCssSelector =
            rawCssSelector !== undefined && rawCssSelector.trim()
              ? validateCssSelector(rawCssSelector)
              : null;
          const cssSelector =
            validatedCssSelector && validatedCssSelector.valid
              ? validatedCssSelector.normalized
              : '';
          let removeSelector = '';
          if (outline.fmmRemoveSelector !== undefined) {
            const validatedRemove = validateCssSelector(
              outline.fmmRemoveSelector,
            );
            removeSelector = validatedRemove.valid
              ? validatedRemove.normalized
              : '';
          } else if (outline.rewriteRules !== undefined) {
            removeSelector = parseMinifluxRemoveSelector(outline.rewriteRules);
          }
          const rawUrlRewriteRules =
            outline.fmmUrlRewriteRules ?? outline.urlRewriteRules;
          const validatedUrlRewriteRules =
            rawUrlRewriteRules !== undefined && rawUrlRewriteRules.trim()
              ? validateUrlRewriteRule(rawUrlRewriteRules)
              : null;
          const urlRewriteRules =
            validatedUrlRewriteRules && validatedUrlRewriteRules.valid
              ? validatedUrlRewriteRules.normalized
              : '';
          const urlRewriteWarning =
            validatedUrlRewriteRules && !validatedUrlRewriteRules.valid
              ? `Ignored invalid URL rewrite rule for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${validatedUrlRewriteRules.error}`
              : null;
          const selectorWarning =
            validatedCssSelector &&
            !validatedCssSelector.valid &&
            (outline.fmmCssSelector !== undefined || Boolean(fetchFullText))
              ? `Ignored invalid CSS selector for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${validatedCssSelector.error}`
              : null;
          const userAgent =
            validatedUserAgent && validatedUserAgent.valid
              ? validatedUserAgent.value
              : '';
          const cookieHeader =
            validatedCookie && validatedCookie.valid && validatedCookie.value
              ? protectFeedSecret(validatedCookie.value)
              : '';
          const authUsername = extractedCredentials.hadEmbeddedCredentials
            ? usernameValidation.value
            : fmmUsernameValidation
              ? fmmUsernameValidation.value
              : '';
          const authPassword = passwordValidation.value
            ? protectFeedSecret(passwordValidation.value)
            : '';
          const sanitizedOutlineText = sanitizeOpmlTitle(outline.text);
          const customTitle =
            parseOpmlBoolean(outline.fmmCustomTitle, false) &&
            Boolean(sanitizedOutlineText.trim())
              ? 1
              : 0;
          const initialTitle =
            !customTitle &&
            isFallbackUrlTitle(
              outline.text,
              rawXmlUrl,
              feedUrl,
              storedUrl,
              storedUrl,
            )
              ? ''
              : sanitizedOutlineText;
          const openMode =
            outline.fmmOpenMode && isArticleOpenMode(outline.fmmOpenMode)
              ? outline.fmmOpenMode
              : null;
          const trimmedDefaultSort = outline.fmmDefaultSort?.trim() ?? '';
          const defaultSort =
            trimmedDefaultSort && isArticleSort(trimmedDefaultSort)
              ? trimmedDefaultSort
              : null;
          const defaultSortWarning =
            trimmedDefaultSort && !isArticleSort(trimmedDefaultSort)
              ? `Ignored invalid default sort for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${trimmedDefaultSort}`
              : null;
          const dedupStrategy: DedupStrategy =
            parseOpmlDedupStrategy(outline) ?? 'default';
          const pollIntervalMins = parseOpmlPollInterval(
            outline.fmmPollIntervalMins,
          );
          const autoMarkReadDays = parseOpmlAutoMarkReadDays(
            outline.fmmAutoMarkReadDays,
          );
          const maxUnreadItems = parseOpmlMaxUnreadItems(
            outline.fmmMaxUnreadItems,
          );
          const hideGlobally = parseOpmlBoolean(outline.fmmHideGlobally, false);
          const ignoreEntryUpdates =
            outline.fmmIgnoreEntryUpdates !== undefined
              ? parseOpmlBoolean(outline.fmmIgnoreEntryUpdates, false)
              : parseOpmlBoolean(outline.ignoreEntryUpdates, false);
          let blockRules = '';
          let keepRules = '';
          let markReadRules = '';
          let autoSaveRules = '';
          let autoTagRules = '';
          let filterRulesWarning: string | null = null;
          if (
            outline.fmmBlockRules !== undefined ||
            outline.fmmKeepRules !== undefined ||
            outline.fmmMarkReadRules !== undefined ||
            outline.fmmAutoSaveRules !== undefined ||
            outline.fmmAutoTagRules !== undefined
          ) {
            const parsedFilterRules = parseFeedFilterRulesFields(
              {
                ...(outline.fmmBlockRules !== undefined
                  ? { block_rules: outline.fmmBlockRules }
                  : {}),
                ...(outline.fmmKeepRules !== undefined
                  ? { keep_rules: outline.fmmKeepRules }
                  : {}),
                ...(outline.fmmMarkReadRules !== undefined
                  ? { mark_read_rules: outline.fmmMarkReadRules }
                  : {}),
                ...(outline.fmmAutoSaveRules !== undefined
                  ? { auto_save_rules: outline.fmmAutoSaveRules }
                  : {}),
                ...(outline.fmmAutoTagRules !== undefined
                  ? { auto_tag_rules: outline.fmmAutoTagRules }
                  : {}),
              },
              {
                blockRules: '',
                keepRules: '',
                markReadRules: '',
                autoSaveRules: '',
                autoTagRules: '',
              },
            );
            if (parsedFilterRules.valid) {
              blockRules = parsedFilterRules.blockRules;
              keepRules = parsedFilterRules.keepRules;
              markReadRules = parsedFilterRules.markReadRules;
              autoSaveRules = parsedFilterRules.autoSaveRules;
              autoTagRules = parsedFilterRules.autoTagRules;
            } else {
              filterRulesWarning = `Ignored invalid filter rules for ${redactUrlCredentials(outline.text || outline.xmlUrl || '')}: ${parsedFilterRules.error}`;
            }
          }
          const initialBlogrollUrl =
            outline.fmmBlogrollUrl !== undefined
              ? (normalizePublicBlogrollUrl(outline.fmmBlogrollUrl) ?? null)
              : null;
          const outlineWarnings = [
            selectorWarning,
            urlRewriteWarning,
            defaultSortWarning,
            filterRulesWarning,
          ].filter((w): w is string => Boolean(w));
          const initialSuspendedReason =
            suspendedDirective.kind === 'set'
              ? suspendedDirective.reason
              : null;
          const initialRedirectedFromUrl =
            redirectedFromDirective.kind === 'set' &&
            redirectedFromDirective.url !== storedUrl
              ? redirectedFromDirective.url
              : null;
          const initialDescription = outline.description || '';
          const initialSiteUrl = safeHttpUrl(outline.htmlUrl) || '';
          const initialIconUrl = safeHttpUrl(outline.fmmIconUrl) || '';
          const initialCategory = normalizeCategory(
            outline.category || defaultCategory,
          );
          let sourceType: string;
          let sourceMetadata: string;
          if (isWebScrapeOpmlOutline(outline)) {
            const webScrapeValidation = validateOpmlWebScrapeSelectors(outline);
            if (!webScrapeValidation.valid) {
              throw new Error(
                `Invalid web scrape selectors: ${webScrapeValidation.error}`,
              );
            }
            sourceType = 'web_scrape';
            sourceMetadata = mergeWebScrapeSourceMetadata(
              '{}',
              webScrapeValidation.selectors,
            );
          } else {
            sourceType = redditSource ? 'reddit' : 'rss';
            sourceMetadata = redditSource
              ? serializeRedditSourceMetadata(redditSource, feedUrl)
              : '{}';
          }

          runOutlineWrite(() =>
            insertFeedStmt.run(
              id,
              storedUrl,
              initialTitle,
              initialDescription,
              initialSiteUrl,
              initialIconUrl,
              initialCategory,
              sourceType,
              sourceMetadata,
              enabled,
              useProxy,
              fetchFullText,
              cssSelector,
              removeSelector,
              urlRewriteRules,
              authUsername,
              authPassword,
              cookieHeader,
              userAgent,
              openMode,
              defaultSort,
              dedupStrategy,
              customTitle,
              pollIntervalMins,
              autoMarkReadDays,
              maxUnreadItems,
              blockRules,
              keepRules,
              markReadRules,
              autoSaveRules,
              autoTagRules,
              hideGlobally,
              ignoreEntryUpdates,
              initialBlogrollUrl,
              initialSuspendedReason,
              initialRedirectedFromUrl,
              now,
              now,
            ),
          );

          const insertedRow: PreloadedOpmlFeedRow = {
            id,
            url: storedUrl,
            title: initialTitle,
            custom_title: customTitle,
            description: initialDescription,
            site_url: initialSiteUrl,
            icon_url: initialIconUrl,
            category: initialCategory,
            source_type: sourceType,
            source_metadata: sourceMetadata,
            enabled: enabled ? 1 : 0,
            use_proxy: useProxy ? 1 : 0,
            fetch_full_text: fetchFullText ? 1 : 0,
            css_selector: cssSelector,
            auth_username: authUsername,
            auth_password: authPassword,
            cookie_header: cookieHeader,
            custom_headers: '',
            user_agent: userAgent,
            remove_selector: removeSelector,
            url_rewrite_rules: urlRewriteRules,
            open_mode: openMode,
            default_sort: defaultSort,
            dedup_strategy: dedupStrategy,
            poll_interval_mins: pollIntervalMins,
            auto_mark_read_days: autoMarkReadDays,
            max_unread_items: maxUnreadItems,
            block_rules: blockRules,
            keep_rules: keepRules,
            mark_read_rules: markReadRules,
            auto_save_rules: autoSaveRules,
            auto_tag_rules: autoTagRules,
            hide_globally: hideGlobally ? 1 : 0,
            ignore_entry_updates: ignoreEntryUpdates ? 1 : 0,
            blogroll_url: initialBlogrollUrl,
            error_count: 0,
            last_error: '',
            last_http_status: null,
            last_fetch_status: 'never',
            poll_suspended_reason: initialSuspendedReason,
            redirected_from_url: initialRedirectedFromUrl,
            updated_at: now,
            _order: nextOrder++,
          };
          feedsById.set(id, insertedRow);
          if (!feedIdByUrl.has(storedUrl)) {
            feedIdByUrl.set(storedUrl, id);
          }
          addRedirectedUrl(initialRedirectedFromUrl, id);
          if (redditSource) {
            registerNormalizedRedditFeed(
              redditFeedIdByNormalizedUrl,
              insertedRow,
            );
          }
          return {
            status: 'added',
            feedId: id,
            warnings: outlineWarnings,
          };
        })();

        if (outcome.warnings && outcome.warnings.length > 0) {
          warnings.push(...outcome.warnings);
        }

        if (outcome.status === 'added') {
          addedFeedIds.add(outcome.feedId);
        } else if (
          outcome.status === 'updated' ||
          outcome.status === 'unchanged'
        ) {
          if (
            !addedFeedIds.has(outcome.feedId) &&
            !initialExistingFeeds.has(outcome.feedId)
          ) {
            initialExistingFeeds.set(outcome.feedId, outcome.initialRow);
          }
          if (outcome.status === 'updated' && outcome.disabledStep) {
            sawDisableTransition.add(outcome.feedId);
          }
          if (outcome.suspendedDirective !== undefined) {
            lastSuspendedDirectiveByFeed.set(
              outcome.feedId,
              outcome.suspendedDirective,
            );
          }
        }
      } catch (err: unknown) {
        if (!isSelected) {
          continue;
        }
        const rawMessage = err instanceof Error ? err.message : 'Unknown error';
        const safeMessage = redactSecrets(redactUrlCredentials(rawMessage));
        const safeLabel = sanitizeOpmlTitle(rawUrlLabel) || '(missing URL)';
        errors.push(`Error importing ${safeLabel}: ${safeMessage}`);
      }
    }

    const reconcileNow = Date.now();
    const addedFetchFeedIds: string[] = [];
    const addedDisabledFeedIds: string[] = [];
    const addedSuspendedFeedIds: string[] = [];

    for (const addedId of addedFeedIds) {
      const finalAdded = feedsById.get(addedId);
      if (!finalAdded) continue;
      const addedSuspended = Boolean(finalAdded.poll_suspended_reason?.trim());
      if (finalAdded.enabled && !addedSuspended) {
        addedFetchFeedIds.push(addedId);
        shouldWakePoller = true;
      } else if (!finalAdded.enabled && sawDisableTransition.has(addedId)) {
        addedDisabledFeedIds.push(addedId);
      } else if (addedSuspended) {
        addedSuspendedFeedIds.push(addedId);
      }
    }

    const unchangedRestorations: Array<{
      id: string;
      updatedAt: number | null;
      authPassword: string;
      cookieHeader: string;
    }> = [];
    const etagResetFeedIds: string[] = [];
    const errorResetUpdates: Array<{
      id: string;
      updatedAt: number | null;
    }> = [];
    const suspendedFetchCancelFeedIds: string[] = [];
    const unreadableSecretCancelFeedIds: string[] = [];
    const authClearTombstoneFeedIds: string[] = [];
    const disabledCancelFeedIds: string[] = [];
    const fullTextDisabledCancelFeedIds: string[] = [];
    const forceOverwriteBackfillFeedIds: string[] = [];
    const forceOverwritePreserveCompletedFeedIds: string[] = [];
    const legacyStampEntries: Array<{
      feedId: string;
      previousSettings: LegacyCrawlSettingsInput;
    }> = [];
    const stubCrawlEntries: UnreadStubCrawlFeedEntry[] = [];
    const recoveredUnreadableCrawlFeedIds: string[] = [];
    const forcedFetchFeedIds: string[] = [];
    const supersedingFetchFeedIds: string[] = [];

    for (const [feedId, initial] of initialExistingFeeds) {
      const final = feedsById.get(feedId);
      if (!final) continue;

      const hasUnreadableSecrets = Boolean(
        (final.auth_password || final.cookie_header || final.custom_headers) &&
        inspectStoredFeedSecrets(final).hasUnreadableSecret,
      );
      if (hasUnreadableSecrets) {
        unreadableSecretCancelFeedIds.push(feedId);
      }

      const wasEnabled = Boolean(initial.enabled);
      const isEnabled = Boolean(final.enabled);
      const initialSuspended = initial.poll_suspended_reason?.trim() || null;
      const finalSuspended = final.poll_suspended_reason?.trim() || null;
      const isSuspended = Boolean(finalSuspended);
      const lastSuspendedDirective = lastSuspendedDirectiveByFeed.get(feedId);
      const netUrlChanged = final.url !== initial.url;
      const initialSourceType = initial.source_type ?? 'rss';
      const finalSourceType = final.source_type ?? 'rss';
      const netWebScrapeConfigChanged =
        (initialSourceType === 'web_scrape' ||
          finalSourceType === 'web_scrape') &&
        (initialSourceType !== finalSourceType ||
          JSON.stringify(
            parseWebScrapeSourceMetadata(initial.source_metadata),
          ) !==
            JSON.stringify(
              parseWebScrapeSourceMetadata(final.source_metadata),
            ));
      const netReEnabled = !wasEnabled && isEnabled;
      const netResumedSuspended =
        !hasUnreadableSecrets &&
        Boolean(initialSuspended) &&
        !isSuspended &&
        (lastSuspendedDirective === 'clear' ||
          netUrlChanged ||
          (netReEnabled && lastSuspendedDirective !== 'set'));
      const netAuthOrHeadersChanged =
        (final.auth_username ?? '') !== (initial.auth_username ?? '') ||
        safeRevealSecretForCompare(final.auth_password) !==
          safeRevealSecretForCompare(initial.auth_password) ||
        safeRevealSecretForCompare(final.cookie_header) !==
          safeRevealSecretForCompare(initial.cookie_header) ||
        (final.custom_headers ?? '') !== (initial.custom_headers ?? '') ||
        (final.user_agent ?? '') !== (initial.user_agent ?? '');
      const netUnreadableStateClamped =
        hasUnreadableSecrets &&
        (final.last_error !== initial.last_error ||
          final.last_http_status !== initial.last_http_status ||
          final.last_fetch_status !== initial.last_fetch_status ||
          (final.error_count ?? 0) !== (initial.error_count ?? 0));

      const hasNetChange =
        netUrlChanged ||
        netResumedSuspended ||
        netUnreadableStateClamped ||
        finalSuspended !== initialSuspended ||
        (final.source_type ?? 'rss') !== (initial.source_type ?? 'rss') ||
        (final.source_metadata ?? '{}') !== (initial.source_metadata ?? '{}') ||
        (final.redirected_from_url?.trim() || null) !==
          (initial.redirected_from_url?.trim() || null) ||
        (final.title ?? '') !== (initial.title ?? '') ||
        (final.custom_title ? 1 : 0) !== (initial.custom_title ? 1 : 0) ||
        (final.description ?? '') !== (initial.description ?? '') ||
        (final.site_url ?? '') !== (initial.site_url ?? '') ||
        (final.icon_url ?? '') !== (initial.icon_url ?? '') ||
        (final.category ?? '') !== (initial.category ?? '') ||
        (final.enabled ? 1 : 0) !== (initial.enabled ? 1 : 0) ||
        (final.use_proxy ? 1 : 0) !== (initial.use_proxy ? 1 : 0) ||
        (final.fetch_full_text ? 1 : 0) !== (initial.fetch_full_text ? 1 : 0) ||
        (final.css_selector ?? '') !== (initial.css_selector ?? '') ||
        netAuthOrHeadersChanged ||
        (final.remove_selector ?? '') !== (initial.remove_selector ?? '') ||
        (final.url_rewrite_rules ?? '') !== (initial.url_rewrite_rules ?? '') ||
        (final.open_mode ?? null) !== (initial.open_mode ?? null) ||
        (final.default_sort ?? null) !== (initial.default_sort ?? null) ||
        normalizeDedupStrategy(final.dedup_strategy) !==
          normalizeDedupStrategy(initial.dedup_strategy) ||
        (final.poll_interval_mins ?? null) !==
          (initial.poll_interval_mins ?? null) ||
        (final.auto_mark_read_days ?? null) !==
          (initial.auto_mark_read_days ?? null) ||
        (final.max_unread_items ?? null) !==
          (initial.max_unread_items ?? null) ||
        (final.block_rules ?? '') !== (initial.block_rules ?? '') ||
        (final.keep_rules ?? '') !== (initial.keep_rules ?? '') ||
        (final.mark_read_rules ?? '') !== (initial.mark_read_rules ?? '') ||
        (final.auto_save_rules ?? '') !== (initial.auto_save_rules ?? '') ||
        (final.auto_tag_rules ?? '') !== (initial.auto_tag_rules ?? '') ||
        (final.hide_globally ? 1 : 0) !== (initial.hide_globally ? 1 : 0) ||
        (final.ignore_entry_updates ? 1 : 0) !==
          (initial.ignore_entry_updates ? 1 : 0) ||
        (final.blogroll_url?.trim() || null) !==
          (initial.blogroll_url?.trim() || null);

      if (!hasNetChange) {
        if (
          final.updated_at !== initial.updated_at ||
          final.auth_password !== initial.auth_password ||
          final.cookie_header !== initial.cookie_header
        ) {
          unchangedRestorations.push({
            id: feedId,
            updatedAt: initial.updated_at,
            authPassword: initial.auth_password ?? '',
            cookieHeader: initial.cookie_header ?? '',
          });
        }
        unchangedFeedIds.add(feedId);
        continue;
      }

      const netDisabledNow = wasEnabled && !isEnabled;
      const netUseProxyChanged =
        Boolean(final.use_proxy) !== Boolean(initial.use_proxy);
      const netFullTextEnabledNow =
        !initial.fetch_full_text && Boolean(final.fetch_full_text);
      const netFullTextDisabledNow =
        Boolean(initial.fetch_full_text) && !final.fetch_full_text;
      const netCssSelectorChanged =
        (final.css_selector ?? '').trim() !==
        (initial.css_selector ?? '').trim();
      const netRemoveSelectorChanged =
        (final.remove_selector ?? '').trim() !==
        (initial.remove_selector ?? '').trim();
      const netUrlRewriteRulesChanged =
        (final.url_rewrite_rules ?? '').trim() !==
        (initial.url_rewrite_rules ?? '').trim();
      const netShouldForceOverwriteBackfill =
        isEnabled &&
        !hasUnreadableSecrets &&
        !netDisabledNow &&
        !netFullTextDisabledNow &&
        ((netRemoveSelectorChanged &&
          (Boolean(final.fetch_full_text) ||
            Boolean((final.css_selector ?? '').trim()) ||
            Boolean((final.remove_selector ?? '').trim()))) ||
          (netUrlRewriteRulesChanged && Boolean(final.fetch_full_text)));
      const netRecoveredUnreadableSuspension =
        !hasUnreadableSecrets &&
        !isSuspended &&
        initialSuspended === CREDENTIALS_UNREADABLE_SUSPENDED_REASON;
      const shouldBackfillCrawls =
        isEnabled &&
        !hasUnreadableSecrets &&
        Boolean(final.fetch_full_text) &&
        (netFullTextEnabledNow ||
          netReEnabled ||
          netCssSelectorChanged ||
          netUrlRewriteRulesChanged ||
          netUseProxyChanged ||
          netAuthOrHeadersChanged ||
          netRecoveredUnreadableSuspension);

      if (
        !netUrlChanged &&
        (netWebScrapeConfigChanged ||
          (isEnabled && netFullTextEnabledNow) ||
          netAuthOrHeadersChanged ||
          netUseProxyChanged ||
          netRecoveredUnreadableSuspension)
      ) {
        etagResetFeedIds.push(feedId);
      }

      if (
        !hasUnreadableSecrets &&
        !isSuspended &&
        (netUrlChanged ||
          netAuthOrHeadersChanged ||
          netUseProxyChanged ||
          netWebScrapeConfigChanged ||
          netReEnabled ||
          netResumedSuspended ||
          netRecoveredUnreadableSuspension)
      ) {
        errorResetUpdates.push({
          id: feedId,
          updatedAt:
            final.updated_at !== initial.updated_at
              ? final.updated_at
              : reconcileNow,
        });
      } else if (
        !hasUnreadableSecrets &&
        isSuspended &&
        finalSuspended !== initialSuspended
      ) {
        suspendedFetchCancelFeedIds.push(feedId);
      }

      if (
        isEnabled &&
        !netDisabledNow &&
        !netFullTextDisabledNow &&
        (netCssSelectorChanged ||
          netRemoveSelectorChanged ||
          netUrlRewriteRulesChanged ||
          netUseProxyChanged ||
          netAuthOrHeadersChanged)
      ) {
        legacyStampEntries.push({
          feedId,
          previousSettings: {
            cssSelector: initial.css_selector ?? '',
            removeSelector: initial.remove_selector ?? '',
            urlRewriteRules: initial.url_rewrite_rules ?? '',
            useProxy: initial.use_proxy ? 1 : 0,
            authUsername: initial.auth_username,
            authPassword: initial.auth_password,
            cookieHeader: initial.cookie_header,
            customHeaders: initial.custom_headers,
            pollSuspendedReason: initial.poll_suspended_reason,
          },
        });
      }

      if (isEnabled && !hasUnreadableSecrets && netAuthOrHeadersChanged) {
        authClearTombstoneFeedIds.push(feedId);
      }

      if (!isEnabled && (netDisabledNow || sawDisableTransition.has(feedId))) {
        if (netDisabledNow) {
          netDisabledFeedIds.add(feedId);
        }
        disabledCancelFeedIds.push(feedId);
      } else if (netFullTextDisabledNow) {
        fullTextDisabledCancelFeedIds.push(feedId);
      } else if (netShouldForceOverwriteBackfill) {
        if (netAuthOrHeadersChanged) {
          forceOverwritePreserveCompletedFeedIds.push(feedId);
        } else {
          forceOverwriteBackfillFeedIds.push(feedId);
        }
        if (netFullTextEnabledNow) {
          shouldWakePoller = true;
        }
      } else if (shouldBackfillCrawls) {
        if (netRecoveredUnreadableSuspension) {
          recoveredUnreadableCrawlFeedIds.push(feedId);
        }
        stubCrawlEntries.push({
          feedId,
          clearTombstones:
            netFullTextEnabledNow ||
            netCssSelectorChanged ||
            netUrlRewriteRulesChanged ||
            netUseProxyChanged ||
            netAuthOrHeadersChanged,
          reextractCrawledWithSelector: Boolean(
            netCssSelectorChanged && final.css_selector,
          ),
          reextractUnauthenticatedCrawls: Boolean(
            netAuthOrHeadersChanged || netRecoveredUnreadableSuspension,
          ),
        });
      }

      const shouldSupersedeFetch =
        netUrlChanged ||
        netAuthOrHeadersChanged ||
        netUseProxyChanged ||
        netWebScrapeConfigChanged ||
        netRecoveredUnreadableSuspension;

      if (!hasUnreadableSecrets && !isSuspended) {
        if (netReEnabled) {
          if (shouldSupersedeFetch) {
            needsResumeReconcileNoFetch.add(feedId);
            supersedingFetchFeedIds.push(feedId);
          } else {
            needsResumeReconcile.add(feedId);
          }
          shouldWakePoller = true;
        } else if ((shouldSupersedeFetch || netResumedSuspended) && isEnabled) {
          if (shouldSupersedeFetch) {
            supersedingFetchFeedIds.push(feedId);
          } else {
            forcedFetchFeedIds.push(feedId);
          }
          shouldWakePoller = true;
        }
      }

      if (netFullTextEnabledNow && isEnabled && !hasUnreadableSecrets) {
        shouldWakePoller = true;
      }

      updatedFeedIds.add(feedId);
      updatedFeedMap.set(feedId, {
        id: feedId,
        enabled: isEnabled,
        title: final.title ? sanitizeOpmlTitle(final.title) : null,
        category: normalizeCategory(final.category),
        openMode: final.open_mode ?? null,
      });
    }

    const RECONCILE_CHUNK_SIZE = 200;

    if (unchangedRestorations.length > 0) {
      const restoreStmt = db.prepare(
        `UPDATE feeds
         SET updated_at = CASE
               WHEN json_type(u.value, '$.updatedAt') = 'null' THEN NULL
               ELSE CAST(json_extract(u.value, '$.updatedAt') AS INTEGER)
             END,
             auth_password = json_extract(u.value, '$.authPassword'),
             cookie_header = json_extract(u.value, '$.cookieHeader')
         FROM json_each(?) AS u
         WHERE feeds.id = json_extract(u.value, '$.id')`,
      );
      for (
        let offset = 0;
        offset < unchangedRestorations.length;
        offset += RECONCILE_CHUNK_SIZE
      ) {
        restoreStmt.run(
          JSON.stringify(
            unchangedRestorations.slice(offset, offset + RECONCILE_CHUNK_SIZE),
          ),
        );
      }
    }

    if (etagResetFeedIds.length > 0) {
      const etagStmt = db.prepare(
        'UPDATE feeds SET etag = NULL, last_modified_header = NULL FROM json_each(?) AS u WHERE feeds.id = u.value',
      );
      for (
        let offset = 0;
        offset < etagResetFeedIds.length;
        offset += RECONCILE_CHUNK_SIZE
      ) {
        etagStmt.run(
          JSON.stringify(
            etagResetFeedIds.slice(offset, offset + RECONCILE_CHUNK_SIZE),
          ),
        );
      }
    }

    if (errorResetUpdates.length > 0) {
      const errorResetStmt = db.prepare(
        `UPDATE feeds
         SET error_count = 0,
             last_error = NULL,
             poll_suspended_reason = NULL,
             last_http_status = NULL,
             last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
             updated_at = CASE
               WHEN json_type(u.value, '$.updatedAt') = 'null' THEN NULL
               ELSE CAST(json_extract(u.value, '$.updatedAt') AS INTEGER)
             END
         FROM json_each(?) AS u
         WHERE feeds.id = json_extract(u.value, '$.id')`,
      );
      for (
        let offset = 0;
        offset < errorResetUpdates.length;
        offset += RECONCILE_CHUNK_SIZE
      ) {
        errorResetStmt.run(
          JSON.stringify(
            errorResetUpdates.slice(offset, offset + RECONCILE_CHUNK_SIZE),
          ),
        );
      }
    }

    if (addedFetchFeedIds.length > 0) {
      enqueueFeedFetchBatch(addedFetchFeedIds, { now: reconcileNow, db });
    }

    const allFetchCancelIds = [
      ...addedDisabledFeedIds,
      ...addedSuspendedFeedIds,
      ...suspendedFetchCancelFeedIds,
      ...unreadableSecretCancelFeedIds,
      ...disabledCancelFeedIds,
    ];
    if (allFetchCancelIds.length > 0) {
      cancelQueuedFeedFetchJobsForFeeds(allFetchCancelIds, reconcileNow, db);
    }

    const allDisabledIds = [...addedDisabledFeedIds, ...disabledCancelFeedIds];
    if (allDisabledIds.length > 0) {
      cancelQueuedArticleWorkForFeeds(allDisabledIds, db);
    }

    const allActiveLogCancelIds = [
      ...addedDisabledFeedIds,
      ...disabledCancelFeedIds,
      ...netDisabledFeedIds,
      ...supersedingFetchFeedIds,
    ];
    if (allActiveLogCancelIds.length > 0) {
      cancelActiveFetchLogsForFeeds(allActiveLogCancelIds, reconcileNow, db);
    }

    const allCrawlCancelIds = [
      ...fullTextDisabledCancelFeedIds,
      ...unreadableSecretCancelFeedIds,
    ];
    if (allCrawlCancelIds.length > 0) {
      cancelQueuedCrawlWorkForFeeds(allCrawlCancelIds, db);
    }

    if (legacyStampEntries.length > 0) {
      stampLegacyCrawlJobSettingsForFeeds(legacyStampEntries, db);
    }

    if (authClearTombstoneFeedIds.length > 0) {
      clearFailedArticleCrawlTombstonesForFeeds(authClearTombstoneFeedIds, {
        now: reconcileNow,
        db,
      });
    }

    if (forceOverwritePreserveCompletedFeedIds.length > 0) {
      clearFailedArticleCrawlTombstonesForFeeds(
        forceOverwritePreserveCompletedFeedIds,
        { now: reconcileNow, preserveCompleted: true, db },
      );
    }
    if (forceOverwriteBackfillFeedIds.length > 0) {
      clearFailedArticleCrawlTombstonesForFeeds(forceOverwriteBackfillFeedIds, {
        now: reconcileNow,
        db,
      });
    }

    const allForceOverwriteIds = [
      ...forceOverwriteBackfillFeedIds,
      ...forceOverwritePreserveCompletedFeedIds,
    ];
    if (allForceOverwriteIds.length > 0) {
      const queuedCrawls = enqueueFeedsCrawlBackfill(allForceOverwriteIds, {
        now: reconcileNow,
        db,
      });
      if (queuedCrawls > 0) {
        shouldWakePoller = true;
      }
    }

    if (recoveredUnreadableCrawlFeedIds.length > 0) {
      for (const feedId of recoveredUnreadableCrawlFeedIds) {
        if (
          retryFailedArticleCrawlsForFeed(feedId, { now: reconcileNow, db }) > 0
        ) {
          shouldWakePoller = true;
        }
      }
    }

    if (stubCrawlEntries.length > 0) {
      const queuedCrawls = enqueueUnreadStubCrawlsForFeeds(stubCrawlEntries, {
        now: reconcileNow,
        db,
      });
      if (queuedCrawls > 0) {
        shouldWakePoller = true;
      }
    }

    if (forcedFetchFeedIds.length > 0) {
      enqueueFeedFetchBatch(forcedFetchFeedIds, {
        force: true,
        resetAttempts: true,
        now: reconcileNow,
        db,
      });
    }
    if (supersedingFetchFeedIds.length > 0) {
      enqueueFeedFetchBatch(supersedingFetchFeedIds, {
        force: true,
        supersedeProcessing: true,
        now: reconcileNow,
        db,
      });
    }

    if (needsResumeReconcile.size > 0) {
      reconcileResumedFeeds([...needsResumeReconcile], {
        now: reconcileNow,
        db,
      });
      shouldWakePoller = true;
    }
    if (needsResumeReconcileNoFetch.size > 0) {
      reconcileResumedFeeds([...needsResumeReconcileNoFetch], {
        now: reconcileNow,
        db,
        enqueueFetch: false,
      });
      shouldWakePoller = true;
    }
  });
  if (typeof importTx.immediate === 'function') {
    importTx.immediate();
  } else {
    importTx();
  }
  if (shouldWakePoller) wakePoller();

  const added = addedFeedIds.size;
  const updated = updatedFeedIds.size;
  const unchanged = unchangedFeedIds.size;
  const skippedOverflow = overflowFeedUrls.size;
  if (skippedOverflow > 0 && maxAdditions !== null) {
    warnings.push(
      `Skipped ${skippedOverflow} additional ${skippedOverflow === 1 ? 'feed' : 'feeds'} because this sync reached the limit of ${maxAdditions} new feeds per sync.`,
    );
  }

  return {
    imported: added + updated,
    added,
    updated,
    unchanged,
    ...(skippedOverflow > 0 ? { skippedOverflow } : {}),
    errors,
    ...(warnings.length > 0 ? { warnings } : {}),
    updatedFeeds: [...updatedFeedMap.values()],
  };
}

export function extractOpmlDocumentTitle(xml: string): string {
  const trimmed = xml.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return '';
  try {
    const normalizedXml = normalizeOpmlXml(trimmed);
    const document = new DOMParser().parseFromString(
      normalizedXml,
      'text/xml',
    ) as unknown as Element;
    const rootElement = Array.from(document.children ?? []).find(
      (el) => el.localName.toLowerCase() === 'opml',
    );
    if (!rootElement) return '';
    const headElement = Array.from(rootElement.children).find(
      (el) => el.localName.toLowerCase() === 'head',
    );
    if (!headElement) return '';
    const titleElement = Array.from(headElement.children).find(
      (el) => el.localName.toLowerCase() === 'title',
    );
    const rawTitle = titleElement?.textContent?.trim() ?? '';
    return rawTitle
      ? sanitizeOpmlTitle(decodeHtmlEntities(rawTitle)).trim()
      : '';
  } catch {
    return '';
  }
}

export type RemoteOpmlFetchOptions = {
  etag?: string | null;
  lastModified?: string | null;
  signal?: AbortSignal;
};

export type RemoteOpmlFetchResult = {
  xml: string;
  resolvedUrl: string;
  discoveredFromUrl?: string;
  permanentRedirect?: boolean;
  subscriptionUrl?: string;
  notModified?: boolean;
  etag?: string | null;
  lastModified?: string | null;
};

const MAX_REMOTE_BLOGROLL_CANDIDATES = 5;

function classifyLeadingDocumentKind(
  raw: string,
  contentType = '',
): 'opml' | 'html' | 'feed' | 'other' {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  let pos = 0;
  while (pos < trimmed.length) {
    while (pos < trimmed.length && isXmlWhitespace(trimmed[pos])) pos += 1;
    if (trimmed.startsWith('<?', pos)) {
      const end = trimmed.indexOf('?>', pos + 2);
      if (end === -1) break;
      pos = end + 2;
      continue;
    }
    if (trimmed.startsWith('<!--', pos)) {
      const end = trimmed.indexOf('-->', pos + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(trimmed.slice(pos, pos + 10))) {
      if (/^<!doctype\s+html\b/i.test(trimmed.slice(pos, pos + 32))) {
        return 'html';
      }
      const nextPos = skipDoctypeDeclaration(trimmed, pos + 9);
      if (nextPos === -1) break;
      pos = nextPos;
      continue;
    }
    break;
  }

  if (trimmed[pos] === '<' && trimmed[pos + 1] !== '/') {
    const firstTag = readXmlName(trimmed, pos + 1).toLowerCase();
    if (firstTag === 'opml' || firstTag.endsWith(':opml')) {
      return 'opml';
    }
    if (firstTag === 'html') {
      return 'html';
    }
    if (
      firstTag === 'rss' ||
      firstTag === 'feed' ||
      firstTag === 'rdf' ||
      firstTag === 'rdf:rdf' ||
      firstTag === 'channel' ||
      firstTag.endsWith(':feed') ||
      firstTag.endsWith(':rss') ||
      firstTag.endsWith(':rdf')
    ) {
      return 'feed';
    }
  }

  if (/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType)) {
    return 'html';
  }
  return 'other';
}

export async function fetchRemoteOpmlWithSource(
  rawUrl: string,
  options?: RemoteOpmlFetchOptions,
): Promise<RemoteOpmlFetchResult> {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new OpmlValidationError('Remote OPML URL is required.');
  }

  const normalizedUrl = normalizeExplicitFeedUriOrHandle(trimmed);
  const safeLabel = redactSecrets(redactUrlCredentials(trimmed));
  const requestHeaders: Record<string, string> = {
    Accept:
      'text/x-opml, application/xml, text/xml, application/rss+xml, application/atom+xml, text/html;q=0.9, text/plain;q=0.8, */*;q=0.7',
    'User-Agent': BROWSER_USER_AGENT,
  };
  const ifNoneMatch =
    typeof options?.etag === 'string' ? options.etag.trim() : '';
  if (ifNoneMatch) {
    requestHeaders['If-None-Match'] = ifNoneMatch;
  }
  const ifModifiedSince =
    typeof options?.lastModified === 'string'
      ? options.lastModified.trim()
      : '';
  if (ifModifiedSince) {
    requestHeaders['If-Modified-Since'] = ifModifiedSince;
  }

  const callerSignal = options?.signal;
  const createRequestSignal = (timeoutMs: number): AbortSignal => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;
  };

  try {
    callerSignal?.throwIfAborted();
    const {
      response,
      finalUrl: fetchedFinalUrl,
      permanentRedirect,
      permanentRedirectUrl,
    } = await fetchSafe(
      normalizedUrl,
      {
        headers: requestHeaders,
        signal: createRequestSignal(15_000),
      },
      {
        maxBytes: MAX_FEED_RESPONSE_BYTES,
        maxRedirects: DEFAULT_MAX_REDIRECTS,
      },
    );
    const finalUrl = fetchedFinalUrl || response.url || normalizedUrl;
    const redactedFinalUrl = redactUrlCredentials(finalUrl);
    const directSubscriptionUrl = permanentRedirect
      ? redactUrlCredentials(permanentRedirectUrl || finalUrl)
      : undefined;

    if (response.status === 304) {
      await response.body?.cancel();
      return {
        xml: '',
        resolvedUrl: redactedFinalUrl,
        permanentRedirect: Boolean(permanentRedirect),
        ...(directSubscriptionUrl
          ? { subscriptionUrl: directSubscriptionUrl }
          : {}),
        notModified: true,
        etag: response.headers.get('etag') ?? (ifNoneMatch || null),
        lastModified:
          response.headers.get('last-modified') ?? (ifModifiedSince || null),
      };
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new OpmlValidationError(
        `Could not download OPML from ${safeLabel} (HTTP ${response.status}).`,
      );
    }

    const contentType = response.headers.get('content-type') || '';
    const responseEtag = response.headers.get('etag');
    const responseLastModified = response.headers.get('last-modified');
    const text = await readResponseText(
      response,
      MAX_FEED_RESPONSE_BYTES,
      (bytes) => decodeXmlBytes(bytes, contentType),
    );

    const docKind = classifyLeadingDocumentKind(text, contentType);
    if (docKind === 'opml') {
      return {
        xml: text,
        resolvedUrl: redactedFinalUrl,
        permanentRedirect: Boolean(permanentRedirect),
        ...(directSubscriptionUrl
          ? { subscriptionUrl: directSubscriptionUrl }
          : {}),
        etag: responseEtag,
        lastModified: responseLastModified,
      };
    }

    if (docKind === 'html' || docKind === 'feed') {
      const seenCandidates = new Set<string>();
      const candidateUrls: string[] = [];
      let blockedPrivateOrInvalid = false;

      const addCandidate = (url: string | undefined) => {
        if (!url || seenCandidates.has(url)) return;
        if (url === redactedFinalUrl) return;
        seenCandidates.add(url);
        candidateUrls.push(url);
      };

      const headerDiscovery = extractBlogrollCandidatesFromLinkHeader(
        response.headers.get('link'),
        redactedFinalUrl,
      );
      if (headerDiscovery.blockedPrivateOrInvalid) {
        blockedPrivateOrInvalid = true;
      }
      for (const candidate of headerDiscovery.candidates) {
        addCandidate(candidate);
      }

      if (docKind === 'html') {
        const htmlDiscovery = extractBlogrollCandidatesFromHtml(
          text,
          redactedFinalUrl,
        );
        if (htmlDiscovery.blockedPrivateOrInvalid) {
          blockedPrivateOrInvalid = true;
        }
        for (const candidate of htmlDiscovery.candidates) {
          addCandidate(candidate);
        }
      } else {
        const rssDiscovery = extractRssSourceBlogrollUrl(
          text,
          redactedFinalUrl,
        );
        if (rssDiscovery.blockedPrivateOrInvalid) {
          blockedPrivateOrInvalid = true;
        }
        addCandidate(rssDiscovery.url);
      }

      try {
        const wellKnownOrigin = new URL(redactedFinalUrl).origin;
        addCandidate(
          normalizePublicBlogrollUrl(
            '/.well-known/recommendations.opml',
            wellKnownOrigin,
          ),
        );
      } catch {
        // Ignore malformed origin
      }

      for (const candidateUrl of candidateUrls.slice(
        0,
        MAX_REMOTE_BLOGROLL_CANDIDATES,
      )) {
        callerSignal?.throwIfAborted();
        try {
          const {
            response: candidateResponse,
            finalUrl: fetchedCandidateFinalUrl,
            permanentRedirect: candidatePermanentRedirect,
            permanentRedirectUrl: candidatePermanentRedirectUrl,
          } = await fetchSafe(
            candidateUrl,
            {
              headers: {
                Accept:
                  'text/x-opml, application/xml, text/xml, text/plain;q=0.9, */*;q=0.8',
                'User-Agent': BROWSER_USER_AGENT,
              },
              signal: createRequestSignal(10_000),
            },
            {
              maxBytes: MAX_FEED_RESPONSE_BYTES,
              maxRedirects: DEFAULT_MAX_REDIRECTS,
            },
          );
          if (!candidateResponse.ok) {
            await candidateResponse.body?.cancel();
            continue;
          }
          const candidateContentType =
            candidateResponse.headers.get('content-type') || '';
          const candidateText = await readResponseText(
            candidateResponse,
            MAX_FEED_RESPONSE_BYTES,
            (bytes) => decodeXmlBytes(bytes, candidateContentType),
          );
          if (
            classifyLeadingDocumentKind(candidateText, candidateContentType) ===
            'opml'
          ) {
            const candidateFinalUrl =
              fetchedCandidateFinalUrl || candidateResponse.url || candidateUrl;
            const redactedCandidateFinalUrl =
              redactUrlCredentials(candidateFinalUrl);
            const candidateSubscriptionUrl = redactUrlCredentials(
              candidatePermanentRedirect
                ? candidatePermanentRedirectUrl || candidateFinalUrl
                : candidateUrl,
            );
            return {
              xml: candidateText,
              resolvedUrl: redactedCandidateFinalUrl,
              discoveredFromUrl: redactedFinalUrl,
              permanentRedirect: Boolean(candidatePermanentRedirect),
              subscriptionUrl: candidateSubscriptionUrl,
              etag: candidateResponse.headers.get('etag'),
              lastModified: candidateResponse.headers.get('last-modified'),
            };
          }
        } catch (candidateErr: unknown) {
          if (callerSignal?.aborted) {
            throw candidateErr;
          }
          if (
            candidateErr instanceof SafeFetchError &&
            (candidateErr.code === 'private_network' ||
              candidateErr.code === 'invalid_url')
          ) {
            blockedPrivateOrInvalid = true;
          }
          // Try next blogroll candidate
        }
      }

      if (blockedPrivateOrInvalid) {
        throw new OpmlValidationError(
          'The advertised blogroll URL was blocked because only public http/https URLs are allowed.',
        );
      }
    }

    return {
      xml: text,
      resolvedUrl: redactedFinalUrl,
      permanentRedirect: Boolean(permanentRedirect),
      ...(directSubscriptionUrl
        ? { subscriptionUrl: directSubscriptionUrl }
        : {}),
    };
  } catch (err: unknown) {
    if (callerSignal?.aborted) {
      throw err;
    }
    if (err instanceof OpmlValidationError) {
      throw err;
    }
    if (err instanceof SafeFetchError) {
      throw new OpmlValidationError(
        redactSecrets(redactUrlCredentials(err.message)),
      );
    }
    const rawMessage =
      err instanceof Error && err.message
        ? redactSecrets(redactUrlCredentials(err.message))
        : 'Network request failed';
    throw new OpmlValidationError(
      `Could not download OPML from ${safeLabel}: ${rawMessage}`,
    );
  }
}

export async function fetchRemoteOpml(rawUrl: string): Promise<string> {
  const result = await fetchRemoteOpmlWithSource(rawUrl);
  return result.xml;
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;');
}

function getExportUrl(
  feed: Pick<OpmlExportFeedRow, 'url' | 'source_type' | 'source_metadata'>,
): string {
  if (feed.source_type !== 'reddit' || !feed.source_metadata) return feed.url;
  return (
    parseRedditSourceMetadata(feed.source_metadata).originalUrl || feed.url
  );
}
