import crypto from 'node:crypto';
import { parseHTML } from 'linkedom';
import { validateCssSelector } from '#lib/server/archive.ts';
import { applyCustomHeadersToRecord } from '#lib/server/feed-auth.ts';
import {
  buildCaughtFetchErrorResult,
  buildHttpErrorFetchResult,
  type FetchResult,
  type FetchedItem,
} from '#lib/server/feed/fetcher.ts';
import {
  BROWSER_USER_AGENT,
  MAX_HTML_RESPONSE_BYTES,
  fetchSafe,
  readResponseText,
  validatePublicUrl,
} from '#lib/server/network.ts';
import { truncateSummary } from '#lib/server/normalization.ts';
import { decodeHtmlBytes } from '#lib/utils/format.ts';
import {
  WEB_SCRAPE_OPTIONAL_SELECTOR_FIELDS,
  WEB_SCRAPE_REQUIRED_SELECTOR_FIELDS,
  WEB_SCRAPE_SELECTOR_FIELDS,
  parseWebScrapeSelectorsFromMetadata,
  type WebScrapeSelectorField,
  type WebScrapeSelectors,
} from '#lib/web-scrape.ts';

export {
  WEB_SCRAPE_OPTIONAL_SELECTOR_FIELDS,
  WEB_SCRAPE_REQUIRED_SELECTOR_FIELDS,
  WEB_SCRAPE_SELECTOR_FIELDS,
  parseWebScrapeSelectorsFromMetadata,
  type WebScrapeSelectorField,
  type WebScrapeSelectors,
};

export const MAX_WEB_SCRAPE_ITEMS = 100;
const MAX_SCRAPED_TITLE_LENGTH = 500;
const MAX_SCRAPED_DATE_LENGTH = 128;

export type WebScrapeSelectorValidationResult =
  | { valid: true; selectors: WebScrapeSelectors }
  | { valid: false; error: string; field: WebScrapeSelectorField };

export function hasWebScrapeSelectorFields(
  body: Record<string, unknown>,
): boolean {
  return WEB_SCRAPE_SELECTOR_FIELDS.some((field) => body[field] !== undefined);
}

export function validateWebScrapeSelectors(
  input: Record<string, unknown>,
  defaults?: Partial<WebScrapeSelectors>,
): WebScrapeSelectorValidationResult {
  const resolved: Record<WebScrapeSelectorField, string> = {
    item_selector: defaults?.item_selector?.trim() ?? '',
    title_selector: defaults?.title_selector?.trim() ?? '',
    link_selector: defaults?.link_selector?.trim() ?? '',
    summary_selector: defaults?.summary_selector?.trim() ?? '',
    date_selector: defaults?.date_selector?.trim() ?? '',
  };

  for (const field of WEB_SCRAPE_SELECTOR_FIELDS) {
    const raw = input[field];
    if (raw === undefined) continue;
    if (raw === null) {
      resolved[field] = '';
      continue;
    }
    if (typeof raw !== 'string') {
      return {
        valid: false,
        error: `${field} must be a string`,
        field,
      };
    }
    resolved[field] = raw.trim();
  }

  for (const field of WEB_SCRAPE_REQUIRED_SELECTOR_FIELDS) {
    if (!resolved[field]) {
      return {
        valid: false,
        error: `${field} is required`,
        field,
      };
    }
    const validation = validateCssSelector(resolved[field]);
    if (!validation.valid) {
      return {
        valid: false,
        error: validation.error,
        field,
      };
    }
    resolved[field] = validation.normalized;
  }

  for (const field of WEB_SCRAPE_OPTIONAL_SELECTOR_FIELDS) {
    if (!resolved[field]) continue;
    const validation = validateCssSelector(resolved[field]);
    if (!validation.valid) {
      return {
        valid: false,
        error: validation.error,
        field,
      };
    }
    resolved[field] = validation.normalized;
  }

  return {
    valid: true,
    selectors: {
      item_selector: resolved.item_selector,
      title_selector: resolved.title_selector,
      link_selector: resolved.link_selector,
      ...(resolved.summary_selector
        ? { summary_selector: resolved.summary_selector }
        : {}),
      ...(resolved.date_selector
        ? { date_selector: resolved.date_selector }
        : {}),
    },
  };
}

export function parseWebScrapeSourceMetadata(
  sourceMetadata: string | null | undefined,
): WebScrapeSelectors | null {
  const raw = parseWebScrapeSelectorsFromMetadata(sourceMetadata);
  const validated = validateWebScrapeSelectors(raw);
  return validated.valid ? validated.selectors : null;
}

export function mergeWebScrapeSourceMetadata(
  existingMetadata: string | null | undefined,
  selectors: WebScrapeSelectors,
): string {
  let base: Record<string, unknown> = {};
  if (existingMetadata && typeof existingMetadata === 'string') {
    try {
      const parsed: unknown = JSON.parse(existingMetadata);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  }

  base.item_selector = selectors.item_selector;
  base.title_selector = selectors.title_selector;
  base.link_selector = selectors.link_selector;
  if (selectors.summary_selector) {
    base.summary_selector = selectors.summary_selector;
  } else {
    delete base.summary_selector;
  }
  if (selectors.date_selector) {
    base.date_selector = selectors.date_selector;
  } else {
    delete base.date_selector;
  }

  return JSON.stringify(base);
}

export function buildWebScrapeCacheFingerprint(
  selectors: WebScrapeSelectors,
): string {
  const payload = JSON.stringify([
    selectors.item_selector,
    selectors.title_selector,
    selectors.link_selector,
    selectors.summary_selector ?? '',
    selectors.date_selector ?? '',
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function stripDoctypeDeclarations(html: string): string {
  return html.replace(/<!DOCTYPE[^>]*>/gi, '');
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

type QueryableElement = {
  querySelector(selector: string): QueryableElement | null;
  matches?(selector: string): boolean;
  getAttribute(name: string): string | null;
  textContent: string | null;
};

function findWithinItem(
  itemEl: QueryableElement,
  selector: string,
): QueryableElement | null {
  const descendant = itemEl.querySelector(selector);
  if (descendant) return descendant;
  if (typeof itemEl.matches === 'function') {
    try {
      if (itemEl.matches(selector)) {
        return itemEl;
      }
    } catch {
      // Ignore matches() edge cases in linkedom
    }
  }
  return null;
}

export function parseSafeScrapeDate(
  raw: string | null | undefined,
): Date | undefined {
  if (!raw) return undefined;
  const trimmed = normalizeWhitespace(raw);
  if (!trimmed || trimmed.length > MAX_SCRAPED_DATE_LENGTH) {
    return undefined;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return undefined;
  }

  const date = new Date(parsedMs);
  const year = date.getUTCFullYear();
  const maxYear = new Date().getUTCFullYear() + 2;
  if (year < 1970 || year > maxYear) {
    return undefined;
  }

  return date;
}

function resolvePublicLink(rawHref: string, baseUrl: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }
  try {
    return validatePublicUrl(resolved).href;
  } catch {
    return null;
  }
}

export interface WebScrapeExtractionResult {
  items: FetchedItem[];
  matchedCount: number;
  skippedInvalidLinks: number;
  pageTitle: string;
  pageDescription: string;
  imageUrl?: string;
}

export function extractWebScrapeItems(
  html: string,
  pageUrl: string,
  selectors: WebScrapeSelectors,
  options: { maxItems?: number } = {},
): WebScrapeExtractionResult {
  const maxItems = Math.max(
    1,
    Math.min(options.maxItems ?? MAX_WEB_SCRAPE_ITEMS, MAX_WEB_SCRAPE_ITEMS),
  );
  const domHtml = stripDoctypeDeclarations(html);
  const { document } = parseHTML(domHtml || '<html><body></body></html>');
  const rawBaseHref =
    document.querySelector('head base[href]')?.getAttribute('href') ?? '';
  const effectiveBaseUrl = resolvePublicLink(rawBaseHref, pageUrl) ?? pageUrl;

  const pageTitle = normalizeWhitespace(
    document.querySelector('title')?.textContent ?? '',
  ).slice(0, MAX_SCRAPED_TITLE_LENGTH);
  const pageDescription = normalizeWhitespace(
    document
      .querySelector('meta[name="description"]')
      ?.getAttribute('content') ??
      document
        .querySelector('meta[property="og:description"]')
        ?.getAttribute('content') ??
      '',
  ).slice(0, 500);

  let imageUrl: string | undefined;
  const iconHref =
    document
      .querySelector('link[rel="apple-touch-icon"]')
      ?.getAttribute('href') ??
    document.querySelector('link[rel~="icon"]')?.getAttribute('href') ??
    '';
  if (iconHref) {
    imageUrl = resolvePublicLink(iconHref, effectiveBaseUrl) ?? undefined;
  }

  const matchedNodes = Array.from(
    document.querySelectorAll(selectors.item_selector),
  ) as unknown as QueryableElement[];
  const matchedCount = matchedNodes.length;

  const items: FetchedItem[] = [];
  const seenUrls = new Set<string>();
  let skippedInvalidLinks = 0;

  for (const node of matchedNodes) {
    if (items.length >= maxItems) break;

    const linkEl = findWithinItem(node, selectors.link_selector);
    const rawHref = linkEl?.getAttribute('href') ?? '';
    const canonicalUrl = resolvePublicLink(rawHref, effectiveBaseUrl);
    if (!canonicalUrl) {
      skippedInvalidLinks += 1;
      continue;
    }

    if (seenUrls.has(canonicalUrl)) {
      continue;
    }
    seenUrls.add(canonicalUrl);

    const titleEl = findWithinItem(node, selectors.title_selector);
    const rawTitle = normalizeWhitespace(
      titleEl?.textContent ?? linkEl?.textContent ?? '',
    ).slice(0, MAX_SCRAPED_TITLE_LENGTH);
    const title = rawTitle || canonicalUrl;

    let summary: string | undefined;
    if (selectors.summary_selector) {
      const summaryEl = findWithinItem(node, selectors.summary_selector);
      const rawSummary = normalizeWhitespace(summaryEl?.textContent ?? '');
      if (rawSummary) {
        summary = truncateSummary(rawSummary);
      }
    }

    let publishedAt: Date | undefined;
    if (selectors.date_selector) {
      const dateEl = findWithinItem(node, selectors.date_selector);
      if (dateEl) {
        publishedAt =
          parseSafeScrapeDate(dateEl.getAttribute('datetime')) ??
          parseSafeScrapeDate(dateEl.getAttribute('content')) ??
          parseSafeScrapeDate(dateEl.textContent);
      }
    }

    items.push({
      guid: canonicalUrl,
      url: canonicalUrl,
      title,
      ...(summary ? { summary } : {}),
      bodyOrigin: summary ? 'summary' : 'empty',
      categories: [],
      ...(publishedAt ? { publishedAt } : {}),
    });
  }

  return {
    items,
    matchedCount,
    skippedInvalidLinks,
    pageTitle,
    pageDescription,
    ...(imageUrl ? { imageUrl } : {}),
  };
}

export interface WebScrapeFetchResult extends FetchResult {
  matchedCount?: number;
  errorField?: WebScrapeSelectorField | 'url';
}

export async function fetchWebScrapeSource(
  pageUrl: string,
  selectors: WebScrapeSelectors,
  options: {
    proxyBaseUrl?: string;
    etag?: string;
    lastModified?: string;
    deadline?: AbortSignal;
    authorization?: string;
    cookie?: string;
    userAgent?: string;
    customHeaders?: Record<string, string>;
  } = {},
): Promise<WebScrapeFetchResult> {
  const validation = validateWebScrapeSelectors(selectors);
  if (!validation.valid) {
    return {
      success: false,
      items: [],
      error: validation.error,
      errorField: validation.field,
    };
  }
  const normalizedSelectors = validation.selectors;

  const deadline = options.deadline ?? AbortSignal.timeout(15000);
  const headers: Record<string, string> = {
    'User-Agent': options.userAgent?.trim() || BROWSER_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    ...(options.etag ? { 'If-None-Match': options.etag } : {}),
    ...(options.lastModified
      ? { 'If-Modified-Since': options.lastModified }
      : {}),
    ...(options.authorization ? { Authorization: options.authorization } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  applyCustomHeadersToRecord(headers, options.customHeaders, {
    hasAuthorization: Boolean(options.authorization),
  });
  const sensitiveHeaders = options.customHeaders
    ? Object.keys(options.customHeaders)
    : undefined;

  try {
    const { response, finalUrl, permanentRedirect, permanentRedirectUrl } =
      await fetchSafe(
        pageUrl,
        {
          headers,
          signal: deadline,
        },
        {
          proxyBaseUrl: options.proxyBaseUrl,
          maxBytes: MAX_HTML_RESPONSE_BYTES,
          allowedContentTypes: ['text/html', 'application/xhtml+xml'],
          ...(sensitiveHeaders && sensitiveHeaders.length > 0
            ? { sensitiveHeaders }
            : {}),
        },
      );
    const subscriptionUrl = permanentRedirect ? finalUrl : pageUrl;

    if (response.status === 304) {
      await response.body?.cancel();
      const preservedEtag =
        response.headers.get('etag')?.trim() ||
        options.etag?.trim() ||
        undefined;
      const preservedLastModified =
        response.headers.get('last-modified')?.trim() ||
        options.lastModified?.trim() ||
        undefined;
      return {
        success: true,
        items: [],
        notModified: true,
        httpStatus: 304,
        subscriptionUrl,
        ...(permanentRedirect ? { permanentRedirect: true } : {}),
        ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
        ...(preservedEtag ? { etag: preservedEtag } : {}),
        ...(preservedLastModified
          ? { lastModified: preservedLastModified }
          : {}),
      };
    }

    if (!response.ok) {
      const httpErr = await buildHttpErrorFetchResult(response);
      return {
        ...httpErr,
        ...(permanentRedirect ? { permanentRedirect: true } : {}),
        ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
      };
    }

    const responseContentType = response.headers.get('content-type') || '';
    const html = await readResponseText(
      response,
      MAX_HTML_RESPONSE_BYTES,
      (bytes) => decodeHtmlBytes(bytes, responseContentType),
    );
    const extracted = extractWebScrapeItems(
      html,
      finalUrl,
      normalizedSelectors,
    );

    if (extracted.matchedCount === 0) {
      return {
        success: false,
        items: [],
        matchedCount: 0,
        httpStatus: response.status,
        error: 'item_selector matched 0 elements on this page',
        errorField: 'item_selector',
      };
    }

    if (extracted.items.length === 0) {
      return {
        success: false,
        items: [],
        matchedCount: extracted.matchedCount,
        httpStatus: response.status,
        error: `Matched ${extracted.matchedCount} element${extracted.matchedCount === 1 ? '' : 's'}, but link_selector did not find any valid public HTTP/HTTPS links`,
        errorField: 'link_selector',
      };
    }

    const etag = response.headers.get('etag')?.trim() || undefined;
    const lastModified =
      response.headers.get('last-modified')?.trim() || undefined;

    return {
      success: true,
      subscriptionUrl,
      ...(permanentRedirect ? { permanentRedirect: true } : {}),
      ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
      title: extracted.pageTitle || finalUrl,
      description: extracted.pageDescription,
      link: finalUrl,
      ...(extracted.imageUrl ? { imageUrl: extracted.imageUrl } : {}),
      items: extracted.items,
      matchedCount: extracted.matchedCount,
      httpStatus: response.status,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
    };
  } catch (err) {
    return buildCaughtFetchErrorResult(err, 'Failed to fetch web page');
  }
}
