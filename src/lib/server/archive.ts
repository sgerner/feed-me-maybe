import { AsyncLocalStorage } from 'node:async_hooks';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import {
  MIN_CSS_SELECTOR_TEXT_LENGTH,
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import {
  formatContent,
  sanitizeHtml as sanitizeContent,
} from '../utils/format';
import {
  BROWSER_USER_AGENT,
  MAX_HTML_RESPONSE_BYTES,
  SafeFetchError,
  assertPublicNetworkUrl,
  fetchSafe,
  readResponseText,
  retryAtFromHeader,
} from './network';

export { MIN_CSS_SELECTOR_TEXT_LENGTH, MIN_EXTRACTED_ARTICLE_TEXT_LENGTH };

const ARCHIVE_MIRRORS = [
  'https://archive.is',
  'https://archive.today',
  'https://archive.ph',
  'https://archive.vn',
  'https://archive.md',
  'https://archive.fo',
  'https://archive.li',
  'https://archive.wf',
] as const;

const MIRROR_CONCURRENCY = 4;
const MIRROR_DEADLINE_MS = 6_000;
const MIRROR_REQUEST_TIMEOUT_MS = 4_000;
const MIRROR_CHALLENGE_LIMIT = 2;
const SNAPSHOT_CONCURRENCY = 3;
const MAX_SNAPSHOTS_PER_MIRROR = 5;
const JINA_TIMEOUT_MS = 5_000;

export type ArchivedArticle = {
  archiveUrl: string;
  title: string;
  content: string;
  imageUrl?: string;
};

export type PublisherArticleResult = {
  title: string;
  content: string;
  imageUrl?: string;
  selectorMatched?: boolean;
};

export type PublisherFetchFailureReason =
  | 'http_error'
  | 'timeout'
  | 'dns_failure'
  | 'network_error'
  | 'challenge'
  | 'empty_extraction'
  | 'blocked_fetch';

export type PublisherFetchFailure = {
  error: string;
  retryable: boolean;
  permanent: boolean;
  httpStatus?: number;
  retryAt?: number;
  ssrfBlocked?: boolean;
  reason: PublisherFetchFailureReason;
  cause?: unknown;
};

export class PublisherFetchError extends Error {
  readonly retryable: boolean;
  readonly temporary: boolean;
  readonly httpStatus?: number;
  readonly status?: number;
  readonly retryAt?: number;
  readonly ssrfBlocked?: boolean;
  readonly reason?: PublisherFetchFailureReason;

  constructor(
    message: string,
    options: {
      retryable?: boolean;
      temporary?: boolean;
      httpStatus?: number;
      status?: number;
      retryAt?: number;
      ssrfBlocked?: boolean;
      reason?: PublisherFetchFailureReason;
      cause?: unknown;
    } = {},
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'PublisherFetchError';
    const retryable = options.retryable ?? options.temporary ?? true;
    const httpStatus = options.httpStatus ?? options.status;
    this.retryable = retryable;
    this.temporary = retryable;
    this.httpStatus = httpStatus;
    this.status = httpStatus;
    this.retryAt = options.retryAt;
    this.ssrfBlocked = options.ssrfBlocked;
    this.reason = options.reason;
  }
}

type PublisherDiagnosticsStore = {
  now?: number;
  failure: PublisherFetchFailure | null;
};

const publisherFetchDiagnostics =
  new AsyncLocalStorage<PublisherDiagnosticsStore>();

export function isRetryablePublisherHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

function getErrorCode(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function isTimeoutOrAbortError(error: unknown): boolean {
  const candidates = [
    error,
    error instanceof Error ? error.cause : undefined,
  ].filter(Boolean);
  for (const item of candidates) {
    const name = item instanceof Error ? item.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    const code = getErrorCode(item).toUpperCase();
    if (
      code === 'ETIMEDOUT' ||
      code === 'ESOCKETTIMEDOUT' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'UND_ERR_BODY_TIMEOUT'
    ) {
      return true;
    }
    const msg = item instanceof Error ? item.message : String(item);
    if (/\b(?:timed?\s*out|timeout|aborted)\b/i.test(msg)) {
      return true;
    }
  }
  return false;
}

export function classifyPublisherFetchException(
  error: unknown,
): PublisherFetchFailure {
  if (error instanceof PublisherFetchError) {
    return {
      error: error.message || 'Publisher request failed',
      retryable: error.retryable,
      permanent: !error.retryable,
      ...(error.httpStatus !== undefined
        ? { httpStatus: error.httpStatus }
        : {}),
      ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
      ...(error.ssrfBlocked !== undefined
        ? { ssrfBlocked: error.ssrfBlocked }
        : {}),
      reason:
        error.reason ??
        (error.httpStatus !== undefined ? 'http_error' : 'network_error'),
      cause: error.cause ?? error,
    };
  }

  const cause = error instanceof Error ? error.cause : undefined;
  const safeFetchErr =
    error instanceof SafeFetchError
      ? error
      : cause instanceof SafeFetchError
        ? cause
        : undefined;
  if (safeFetchErr) {
    if (safeFetchErr.code === 'dns_failure') {
      return {
        error: safeFetchErr.message || 'Unable to resolve remote host',
        retryable: true,
        permanent: false,
        reason: 'dns_failure',
        cause: safeFetchErr,
      };
    }
    const ssrfBlocked =
      safeFetchErr.code === 'private_network' ||
      safeFetchErr.code === 'invalid_url' ||
      safeFetchErr.code === 'unsafe_redirect';
    return {
      error: safeFetchErr.message || 'Blocked publisher fetch',
      retryable: false,
      permanent: true,
      ssrfBlocked,
      reason: 'blocked_fetch',
      cause: safeFetchErr,
    };
  }

  if (isTimeoutOrAbortError(error)) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Publisher request timed out';
    return {
      error: message,
      retryable: true,
      permanent: false,
      reason: 'timeout',
      cause: error,
    };
  }

  const code = (getErrorCode(error) || getErrorCode(cause)).toUpperCase();
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL') {
    return {
      error:
        error instanceof Error && error.message
          ? error.message
          : 'Unable to resolve remote host',
      retryable: true,
      permanent: false,
      reason: 'dns_failure',
      cause: error,
    };
  }

  return {
    error:
      error instanceof Error && error.message
        ? error.message
        : 'Publisher network request failed',
    retryable: true,
    permanent: false,
    reason: 'network_error',
    cause: error,
  };
}

function recordPublisherFailure(failure: PublisherFetchFailure): void {
  const store = publisherFetchDiagnostics.getStore();
  if (store) {
    store.failure = failure;
  }
}

export async function withPublisherFetchDiagnostics<T>(
  fn: () => Promise<T>,
  options: { now?: number } = {},
): Promise<{ value: T | null; failure?: PublisherFetchFailure }> {
  const store: PublisherDiagnosticsStore = {
    now: options.now,
    failure: null,
  };
  try {
    const value = await publisherFetchDiagnostics.run(store, fn);
    return { value, failure: store.failure ?? undefined };
  } catch (error) {
    return {
      value: null,
      failure: store.failure ?? classifyPublisherFetchException(error),
    };
  }
}

export async function capturePublisherFetchFailure<T>(
  fn: () => Promise<T>,
  options: { now?: number } = {},
): Promise<{ value: T | null; failure: PublisherFetchFailure | null }> {
  const result = await withPublisherFetchDiagnostics(fn, options);
  return {
    value: result.value,
    failure: result.failure ?? null,
  };
}

function plainTextLength(html: string): number {
  return stripTags(html).replace(/\s+/g, ' ').trim().length;
}

function buildHeaders(): HeadersInit {
  return {
    'User-Agent': BROWSER_USER_AGENT,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Sec-Ch-Ua':
      '"Not_A Brand";v="8", "Chromium";v="124", "Google Chrome";v="124"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  };
}

async function fetchPage(
  url: string,
  timeoutMs = 15000,
  proxyBaseUrl?: string,
  deadline?: AbortSignal,
  options: { captureDiagnostics?: boolean; throwOnRetryable?: boolean } = {},
): Promise<{ url: string; html: string } | null> {
  if (deadline?.aborted) {
    return null;
  }
  try {
    const { response, finalUrl } = await fetchSafe(
      url,
      {
        headers: buildHeaders(),
        signal: deadline
          ? AbortSignal.any([deadline, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      },
      {
        proxyBaseUrl,
        maxBytes: MAX_HTML_RESPONSE_BYTES,
        allowedContentTypes: ['text/html', 'application/xhtml+xml'],
      },
    );
    if (!response.ok) {
      const status = response.status;
      const retryable = isRetryablePublisherHttpStatus(status);
      const now = publisherFetchDiagnostics.getStore()?.now ?? Date.now();
      const retryAt = retryable
        ? retryAtFromHeader(response.headers.get('retry-after'), now)
        : undefined;
      const failure: PublisherFetchFailure = {
        error: `Publisher returned HTTP ${status}`,
        retryable,
        permanent: !retryable,
        httpStatus: status,
        ...(retryAt !== undefined ? { retryAt } : {}),
        reason: 'http_error',
      };
      if (options.captureDiagnostics) {
        recordPublisherFailure(failure);
      }
      await response.body?.cancel();
      if (options.throwOnRetryable && retryable) {
        throw new PublisherFetchError(failure.error, {
          retryable: true,
          httpStatus: status,
          retryAt,
          reason: 'http_error',
        });
      }
      return null;
    }
    const html = await readResponseText(response, MAX_HTML_RESPONSE_BYTES);
    return { url: finalUrl, html };
  } catch (error) {
    if (error instanceof PublisherFetchError) {
      throw error;
    }
    const failure = classifyPublisherFetchException(error);
    if (options.captureDiagnostics) {
      recordPublisherFailure(failure);
    }
    if (options.throwOnRetryable && failure.retryable) {
      throw new PublisherFetchError(failure.error, {
        retryable: true,
        httpStatus: failure.httpStatus,
        retryAt: failure.retryAt,
        reason: failure.reason,
        cause: error,
      });
    }
    return null;
  }
}

const MAX_ROOT_HTML_TAG_LENGTH = 4096;

function isHtmlWhitespaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f';
}

function findRootHtmlTagStart(html: string): number {
  let i = html.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < html.length) {
    while (i < html.length && isHtmlWhitespaceChar(html[i])) {
      i++;
    }
    if (i >= html.length) {
      return -1;
    }

    if (html.startsWith('<!--', i)) {
      const commentEnd = html.indexOf('-->', i + 4);
      if (commentEnd === -1) {
        return -1;
      }
      i = commentEnd + 3;
      continue;
    }

    if (html.startsWith('<?', i)) {
      const piEnd = html.indexOf('?>', i + 2);
      if (piEnd === -1) {
        return -1;
      }
      i = piEnd + 2;
      continue;
    }

    if (html.slice(i, i + 9).toLowerCase() === '<!doctype') {
      const next = html[i + 9];
      if (next === '>' || (next !== undefined && isHtmlWhitespaceChar(next))) {
        const doctypeEnd = html.indexOf('>', i + 9);
        if (doctypeEnd === -1) {
          return -1;
        }
        i = doctypeEnd + 1;
        continue;
      }
      return -1;
    }

    if (html.slice(i, i + 5).toLowerCase() !== '<html') {
      return -1;
    }
    const boundary = html[i + 5];
    if (
      boundary === '>' ||
      boundary === '/' ||
      (boundary !== undefined && isHtmlWhitespaceChar(boundary))
    ) {
      return i;
    }
    return -1;
  }

  return -1;
}

function matchesBackgroundColorValue(
  rawValue: string,
  normalizedExpected: string,
): boolean {
  const value = rawValue.trim().toLowerCase();
  if (!value.startsWith(normalizedExpected)) {
    return false;
  }
  const remainder = value.slice(normalizedExpected.length).trim();
  if (!remainder) {
    return true;
  }
  return remainder.startsWith('!') && remainder.slice(1).trim() === 'important';
}

function styleHasBackgroundColor(
  styleValue: string,
  expectedColor: string,
): boolean {
  const normalizedExpected = expectedColor.trim().toLowerCase();
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let declStart = 0;

  for (let i = 0; i <= styleValue.length; i++) {
    const ch = i < styleValue.length ? styleValue[i] : ';';
    if (i < styleValue.length) {
      if (ch === '\\' && i + 1 < styleValue.length) {
        i++;
        continue;
      }
      if (quote) {
        if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        continue;
      }
      if (ch === ')' && parenDepth > 0) {
        parenDepth--;
        continue;
      }
    }

    if (ch === ';' && !quote && parenDepth === 0) {
      const declaration = styleValue.slice(declStart, i);
      declStart = i + 1;
      const colonIndex = declaration.indexOf(':');
      if (colonIndex === -1) {
        continue;
      }
      const prop = declaration.slice(0, colonIndex).trim().toLowerCase();
      if (prop !== 'background-color') {
        continue;
      }
      if (
        matchesBackgroundColorValue(
          declaration.slice(colonIndex + 1),
          normalizedExpected,
        )
      ) {
        return true;
      }
    }
  }

  return false;
}

export function hasRootHtmlBackgroundColor(
  html: string,
  expectedColor: string,
): boolean {
  const tagStart = findRootHtmlTagStart(html);
  if (tagStart === -1) {
    return false;
  }

  const tagSlice = html.slice(tagStart, tagStart + MAX_ROOT_HTML_TAG_LENGTH);
  const tagEnd = tagSlice.indexOf('>');
  if (tagEnd === -1 || tagEnd <= 5) {
    return false;
  }

  let pos = 5;
  while (pos < tagEnd) {
    while (
      pos < tagEnd &&
      (isHtmlWhitespaceChar(tagSlice[pos]) || tagSlice[pos] === '/')
    ) {
      pos++;
    }
    if (pos >= tagEnd) {
      break;
    }

    const nameStart = pos;
    while (
      pos < tagEnd &&
      !isHtmlWhitespaceChar(tagSlice[pos]) &&
      tagSlice[pos] !== '=' &&
      tagSlice[pos] !== '/'
    ) {
      pos++;
    }
    const attrName = tagSlice.slice(nameStart, pos).toLowerCase();

    while (pos < tagEnd && isHtmlWhitespaceChar(tagSlice[pos])) {
      pos++;
    }

    if (pos >= tagEnd || tagSlice[pos] !== '=') {
      continue;
    }
    pos++;

    while (pos < tagEnd && isHtmlWhitespaceChar(tagSlice[pos])) {
      pos++;
    }
    if (pos >= tagEnd) {
      return false;
    }

    let attrValue: string;
    const quote = tagSlice[pos];
    if (quote === '"' || quote === "'") {
      pos++;
      const closeQuote = tagSlice.indexOf(quote, pos);
      if (closeQuote === -1 || closeQuote > tagEnd) {
        return false;
      }
      attrValue = tagSlice.slice(pos, closeQuote);
      pos = closeQuote + 1;
    } else {
      const valueStart = pos;
      while (pos < tagEnd && !isHtmlWhitespaceChar(tagSlice[pos])) {
        pos++;
      }
      attrValue = tagSlice.slice(valueStart, pos);
    }

    if (attrName === 'style') {
      return styleHasBackgroundColor(attrValue, expectedColor);
    }
  }

  return false;
}

export function isCloudflareChallenge(html: string): boolean {
  // Actual archive snapshots have <html style="background-color:#EEEEEE">
  // Challenge pages have plain <html> with challenge text
  if (hasRootHtmlBackgroundColor(html, '#EEEEEE')) {
    return false;
  }

  const lower = html.toLowerCase();
  const challengeIndicators = [
    'one more step',
    'security check',
    'please complete',
    'cf-browser-verification',
    'challenge-form',
    'turnstile',
    'checking your browser',
    'cf-challenge-running',
    'cf-im-under-attack',
    '__cf_chl_jschl_tk__',
    'cdn-cgi/challenge-platform',
    'cf-turnstile',
    'just a moment',
    'attention required',
    'enable javascript and cookies to continue',
    'ddos protection',
    'ray id',
    'cloudflare',
    'verify you are a human',
    "i'm not a robot",
    'recaptcha',
  ];

  for (const indicator of challengeIndicators) {
    if (lower.includes(indicator)) {
      return true;
    }
  }

  return false;
}

const JINA_WARNING_PREFIX = 'warning:';
const JINA_WARNING_ERROR_PHRASE_RE = /^target url returned error\b/i;
const JINA_WARNING_ERROR_TOKEN_RE =
  /\b(?:401|403|404|429|5\d\d|captcha|cloudflare|challenge|blocked|access denied|forbidden)\b/i;

export function isJinaErrorPayload(text: string): boolean {
  if (isCloudflareChallenge(text)) return true;

  let lineStart = 0;
  while (lineStart < text.length) {
    const newlineIndex = text.indexOf('\n', lineStart);
    let lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    while (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 0x0d) {
      lineEnd -= 1;
    }

    if (
      lineEnd - lineStart >= JINA_WARNING_PREFIX.length &&
      (text.charCodeAt(lineStart) | 0x20) === 0x77 &&
      text
        .slice(lineStart, lineStart + JINA_WARNING_PREFIX.length)
        .toLowerCase() === JINA_WARNING_PREFIX
    ) {
      const warningBody = text
        .slice(lineStart + JINA_WARNING_PREFIX.length, lineEnd)
        .trimStart();
      if (
        warningBody.length > 0 &&
        (JINA_WARNING_ERROR_PHRASE_RE.test(warningBody) ||
          JINA_WARNING_ERROR_TOKEN_RE.test(warningBody))
      ) {
        return true;
      }
    }

    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }

  return false;
}

export function isArchiveSnapshotPage(html: string): boolean {
  return hasRootHtmlBackgroundColor(html, '#EEEEEE');
}

export function isArchiveSearchPage(html: string): boolean {
  // Search results pages have the yellow/beige background
  return hasRootHtmlBackgroundColor(html, '#FFFAE1');
}

function extractSnapshotIdsFromSearchPage(
  html: string,
  baseHost: string,
): string[] {
  const ids = new Set<string>();
  const regex = /href=(['"])([^'"]+)\1/gi;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(html)) !== null) {
    const href = match[2].trim();
    if (!href) continue;

    try {
      const resolved = new URL(href, baseHost).toString();
      const parsed = new URL(resolved);
      const host = parsed.origin;
      const path = parsed.pathname.replace(/^\//, '');

      // Skip non-archive hosts and non-snapshot paths
      if (!ARCHIVE_MIRRORS.some((m) => m === host)) continue;
      if (!path || path.includes('/') || path.length < 4) continue;
      if (path === 'search' || path === 'loading' || path.startsWith('http'))
        continue;
      if (!/^[A-Za-z0-9_-]+$/.test(path)) continue;

      ids.add(`${host}/${path}`);
    } catch {
      // Ignore malformed URLs
    }
  }

  return [...ids];
}

function toAsciiLowerCase(value: string): string {
  const lower = value.toLowerCase();
  if (lower.length === value.length) {
    return lower;
  }
  return value.replace(/[A-Z]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 32),
  );
}

function isHtmlWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function isHtmlTagBoundary(code: number): boolean {
  return isHtmlWhitespaceCode(code) || code === 0x2f || code === 0x3e;
}

function parseMetaTagContent(
  rawTag: string,
  lowerTag: string,
  targetProperty: string,
): string | undefined {
  const len = rawTag.length;
  let i = 0;
  let matchedTarget = false;
  let contentValue: string | undefined;

  while (i < len) {
    while (
      i < len &&
      (isHtmlWhitespaceCode(lowerTag.charCodeAt(i)) ||
        lowerTag.charCodeAt(i) === 0x2f)
    ) {
      i++;
    }
    if (i >= len) break;

    const startCode = lowerTag.charCodeAt(i);
    if (startCode === 0x3d) {
      i++;
      continue;
    }
    if (startCode === 0x22 || startCode === 0x27) {
      const quoteChar = startCode === 0x22 ? '"' : "'";
      const closeQuote = rawTag.indexOf(quoteChar, i + 1);
      if (closeQuote === -1) break;
      i = closeQuote + 1;
      continue;
    }

    const nameStart = i;
    while (i < len) {
      const code = lowerTag.charCodeAt(i);
      if (
        isHtmlWhitespaceCode(code) ||
        code === 0x2f ||
        code === 0x3d ||
        code === 0x22 ||
        code === 0x27
      ) {
        break;
      }
      i++;
    }
    const attrName = lowerTag.slice(nameStart, i);

    while (i < len && isHtmlWhitespaceCode(lowerTag.charCodeAt(i))) {
      i++;
    }
    if (i >= len || lowerTag.charCodeAt(i) !== 0x3d) {
      continue;
    }
    i++; // consume '='

    while (i < len && isHtmlWhitespaceCode(lowerTag.charCodeAt(i))) {
      i++;
    }
    if (i >= len) break;

    let attrValue: string;
    const valueStartCode = rawTag.charCodeAt(i);
    if (valueStartCode === 0x22 || valueStartCode === 0x27) {
      const quoteChar = valueStartCode === 0x22 ? '"' : "'";
      const valueStart = i + 1;
      const closeQuote = rawTag.indexOf(quoteChar, valueStart);
      if (closeQuote === -1) {
        break;
      }
      attrValue = rawTag.slice(valueStart, closeQuote);
      i = closeQuote + 1;
    } else {
      if (i === len - 1 && rawTag.charCodeAt(i) === 0x2f) {
        break;
      }
      const valueStart = i;
      while (i < len && !isHtmlWhitespaceCode(lowerTag.charCodeAt(i))) {
        i++;
      }
      attrValue = rawTag.slice(valueStart, i);
    }

    if (attrName === 'property' || attrName === 'name') {
      if (toAsciiLowerCase(attrValue.trim()) === targetProperty) {
        matchedTarget = true;
      }
    } else if (attrName === 'content' && contentValue === undefined) {
      const trimmed = attrValue.trim();
      if (trimmed) {
        contentValue = trimmed;
      }
    }

    if (matchedTarget && contentValue !== undefined) {
      return contentValue;
    }
  }

  return undefined;
}

function extractMetaContentFromLower(
  html: string,
  lowerHtml: string,
  property: string,
): string | undefined {
  const targetProperty = toAsciiLowerCase(property.trim());
  if (!targetProperty) return undefined;

  let cursor = 0;
  while (cursor < lowerHtml.length) {
    const openIndex = lowerHtml.indexOf('<meta', cursor);
    if (openIndex === -1) break;

    const afterTagName = openIndex + 5;
    if (afterTagName >= lowerHtml.length) break;

    const boundaryCode = lowerHtml.charCodeAt(afterTagName);
    if (!isHtmlTagBoundary(boundaryCode)) {
      cursor = afterTagName;
      continue;
    }

    const closeIndex = lowerHtml.indexOf('>', afterTagName);
    if (closeIndex === -1) break;

    if (closeIndex > afterTagName) {
      const matched = parseMetaTagContent(
        html.slice(afterTagName, closeIndex),
        lowerHtml.slice(afterTagName, closeIndex),
        targetProperty,
      );
      if (matched !== undefined) {
        return matched;
      }
    }

    cursor = closeIndex + 1;
  }

  return undefined;
}

function extractImageFromLower(
  html: string,
  lowerHtml: string,
  pageUrl: string,
): string | undefined {
  const image = extractMetaContentFromLower(html, lowerHtml, 'og:image');
  if (!image) return undefined;
  try {
    const parsed = new URL(image, pageUrl);
    return ['http:', 'https:'].includes(parsed.protocol)
      ? parsed.href
      : undefined;
  } catch {
    return undefined;
  }
}

function extractImageFromHtml(
  html: string,
  pageUrl: string,
): string | undefined {
  const cleaned = stripHtmlComments(html);
  return extractImageFromLower(cleaned, toAsciiLowerCase(cleaned), pageUrl);
}

function decodeHtmlEntities(value: string): string {
  const entities: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
  };
  return value.replace(
    /&(?:amp|lt|gt|quot|#39);/gi,
    (match) => entities[match.toLowerCase()] ?? match,
  );
}

function stripTags(value: string): string {
  let openIndex = value.indexOf('<');
  if (openIndex === -1) {
    return value;
  }

  let cursor = 0;
  const parts: string[] = [];
  while (openIndex !== -1) {
    const closeIndex = value.indexOf('>', openIndex + 1);
    if (closeIndex === -1) {
      break;
    }
    if (openIndex > cursor) {
      parts.push(value.slice(cursor, openIndex));
    }
    parts.push(' ');
    cursor = closeIndex + 1;
    openIndex = value.indexOf('<', cursor);
  }

  if (cursor === 0) {
    return value;
  }
  if (cursor < value.length) {
    parts.push(value.slice(cursor));
  }
  return parts.join('');
}

function stripHtmlComments(html: string): string {
  let openIndex = html.indexOf('<!--');
  if (openIndex === -1) {
    return html;
  }

  let cursor = 0;
  const parts: string[] = [];
  while (openIndex !== -1) {
    if (openIndex > cursor) {
      parts.push(html.slice(cursor, openIndex));
    }
    const closeIndex = html.indexOf('-->', openIndex + 4);
    if (closeIndex === -1) {
      cursor = html.length;
      break;
    }
    cursor = closeIndex + 3;
    openIndex = html.indexOf('<!--', cursor);
  }

  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join('');
}

function isHtmlOpenTagDelimiter(ch: string | undefined): boolean {
  return ch === '>' || ch === '/' || isHtmlWhitespaceChar(ch);
}

function findNextOpenTag(
  lowerHtml: string,
  tagName: string,
  fromIndex: number,
): { start: number; end: number } | null {
  const prefix = `<${tagName}`;
  let searchIndex = fromIndex;

  while (searchIndex < lowerHtml.length) {
    const start = lowerHtml.indexOf(prefix, searchIndex);
    if (start === -1) return null;

    const afterName = start + prefix.length;
    if (!isHtmlOpenTagDelimiter(lowerHtml[afterName])) {
      searchIndex = afterName;
      continue;
    }

    const closeAngle = lowerHtml.indexOf('>', afterName);
    if (closeAngle === -1) return null;

    return { start, end: closeAngle + 1 };
  }

  return null;
}

function findNextCloseTag(
  lowerHtml: string,
  tagName: string,
  fromIndex: number,
): { start: number; end: number } | null {
  const prefix = `</${tagName}`;
  let searchIndex = fromIndex;

  while (searchIndex < lowerHtml.length) {
    const start = lowerHtml.indexOf(prefix, searchIndex);
    if (start === -1) return null;

    let cursor = start + prefix.length;
    while (
      cursor < lowerHtml.length &&
      isHtmlWhitespaceChar(lowerHtml[cursor])
    ) {
      cursor++;
    }

    if (cursor >= lowerHtml.length) return null;
    if (lowerHtml[cursor] === '>') {
      return { start, end: cursor + 1 };
    }

    searchIndex = cursor;
  }

  return null;
}

function findFirstClosedTagInnerRange(
  lowerHtml: string,
  tagName: string,
): { start: number; end: number } | null {
  const openTag = findNextOpenTag(lowerHtml, tagName, 0);
  if (!openTag) return null;

  const closeTag = findNextCloseTag(lowerHtml, tagName, openTag.end);
  if (!closeTag) return null;

  return { start: openTag.end, end: closeTag.start };
}

function extractLongestClosedTagOuterHtml(
  html: string,
  lowerHtml: string,
  tagName: string,
): string {
  let bestStart = 0;
  let bestEnd = 0;
  let searchIndex = 0;

  while (searchIndex < lowerHtml.length) {
    const openTag = findNextOpenTag(lowerHtml, tagName, searchIndex);
    if (!openTag) break;

    const closeTag = findNextCloseTag(lowerHtml, tagName, openTag.end);
    if (!closeTag) break;

    if (closeTag.end - openTag.start > bestEnd - bestStart) {
      bestStart = openTag.start;
      bestEnd = closeTag.end;
    }

    searchIndex = closeTag.end;
  }

  return bestEnd > bestStart ? html.slice(bestStart, bestEnd) : '';
}

function extractTitleFromLower(
  html: string,
  lowerHtml: string,
  fallback: string,
): string {
  const ogTitle = extractMetaContentFromLower(html, lowerHtml, 'og:title');
  if (ogTitle) return decodeHtmlEntities(ogTitle);

  const titleRange = findFirstClosedTagInnerRange(lowerHtml, 'title');
  if (titleRange && titleRange.end > titleRange.start) {
    const parsedTitle = decodeHtmlEntities(
      stripTags(html.slice(titleRange.start, titleRange.end)),
    ).trim();
    return parsedTitle || fallback;
  }

  return fallback;
}

function extractTitleFromHtml(html: string, fallback: string): string {
  const cleaned = stripHtmlComments(html);
  return extractTitleFromLower(cleaned, toAsciiLowerCase(cleaned), fallback);
}

function extractCandidateHtml(html: string): string {
  const cleaned = stripHtmlComments(html);
  const lowerCleaned = toAsciiLowerCase(cleaned);
  const bodyRange = findFirstClosedTagInnerRange(lowerCleaned, 'body');
  const body = bodyRange
    ? cleaned.slice(bodyRange.start, bodyRange.end)
    : cleaned;
  const lowerBody = bodyRange
    ? lowerCleaned.slice(bodyRange.start, bodyRange.end)
    : lowerCleaned;

  let best = '';
  for (const tagName of ['article', 'main'] as const) {
    const candidate = extractLongestClosedTagOuterHtml(
      body,
      lowerBody,
      tagName,
    );
    if (candidate.length > best.length) {
      best = candidate;
    }
  }

  return best || body;
}

const MAX_CSS_SELECTOR_LENGTH = 500;

export type CssSelectorValidationResult =
  { valid: true; normalized: string } | { valid: false; error: string };

function findClosingCssQuote(input: string, openQuoteIndex: number): number {
  const quote = input[openQuoteIndex];
  for (let i = openQuoteIndex + 1; i < input.length; i++) {
    if (input[i] === '\\') {
      i++;
      continue;
    }
    if (input[i] === quote) {
      return i;
    }
  }
  return -1;
}

function scanCssUnquoted(
  input: string,
  startIndex: number,
  onChar: (ch: string, index: number) => boolean | void,
): { unclosedQuote: boolean } {
  for (let i = startIndex; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const closeQuote = findClosingCssQuote(input, i);
      if (closeQuote === -1) {
        return { unclosedQuote: true };
      }
      i = closeQuote;
      continue;
    }
    if (onChar(ch, i) === false) {
      return { unclosedQuote: false };
    }
  }
  return { unclosedQuote: false };
}

function splitTopLevelCommas(
  input: string,
): { parts: string[] } | { error: string } {
  const parts: string[] = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let start = 0;
  let syntaxError: string | null = null;

  const { unclosedQuote } = scanCssUnquoted(input, 0, (ch, i) => {
    if (ch === '[') {
      bracketDepth++;
      return;
    }
    if (ch === ']') {
      bracketDepth--;
      if (bracketDepth < 0) {
        syntaxError = 'Unbalanced square brackets in CSS selector';
        return false;
      }
      return;
    }
    if (bracketDepth > 0) {
      return;
    }
    if (ch === '(') {
      parenDepth++;
      return;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) {
        syntaxError = 'Unbalanced parentheses in CSS selector';
        return false;
      }
      return;
    }
    if (ch === ',' && parenDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  });

  if (syntaxError) {
    return { error: syntaxError };
  }
  if (unclosedQuote) {
    return { error: 'Unclosed string literal in CSS selector' };
  }
  if (bracketDepth !== 0) {
    return { error: 'Unbalanced square brackets in CSS selector' };
  }
  if (parenDepth !== 0) {
    return { error: 'Unbalanced parentheses in CSS selector' };
  }

  parts.push(input.slice(start));
  return { parts };
}

function consumeCssIdentifier(
  input: string,
  start: number,
  allowColon = false,
): { nextIndex: number } | null {
  if (start >= input.length) return null;

  let i = start;
  if (input[i] === '\\') {
    if (i + 1 >= input.length) return null;
    i += 2;
  } else if (input[i] === '-') {
    if (i + 1 >= input.length) return null;
    const next = input[i + 1];
    if (next === '\\') {
      if (i + 2 >= input.length) return null;
      i += 3;
    } else if (/[A-Za-z_-]/.test(next)) {
      i += 2;
    } else {
      return null;
    }
  } else if (/[A-Za-z_]/.test(input[i])) {
    i++;
  } else {
    return null;
  }

  const bodyCharPattern = allowColon ? /[A-Za-z0-9_:-]/ : /[A-Za-z0-9_-]/;
  while (i < input.length) {
    if (input[i] === '\\') {
      if (i + 1 >= input.length) return null;
      i += 2;
    } else if (bodyCharPattern.test(input[i])) {
      i++;
    } else {
      break;
    }
  }

  return { nextIndex: i };
}

function findMatchingBracket(input: string, openIndex: number): number {
  let matchIndex = -1;
  scanCssUnquoted(input, openIndex + 1, (ch, i) => {
    if (ch === ']') {
      matchIndex = i;
      return false;
    }
  });
  return matchIndex;
}

function findMatchingParen(input: string, openIndex: number): number {
  let bracketDepth = 0;
  let parenDepth = 1;
  let matchIndex = -1;
  scanCssUnquoted(input, openIndex + 1, (ch, i) => {
    if (ch === '[') {
      bracketDepth++;
      return;
    }
    if (ch === ']' && bracketDepth > 0) {
      bracketDepth--;
      return;
    }
    if (bracketDepth > 0) {
      return;
    }
    if (ch === '(') {
      parenDepth++;
      return;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        matchIndex = i;
        return false;
      }
    }
  });
  return matchIndex;
}

function validateAttributeSelector(inner: string): string | null {
  const trimmed = inner.trim();
  if (!trimmed) return 'Empty attribute selector';

  const attrIdent = consumeCssIdentifier(trimmed, 0, true);
  if (!attrIdent) return 'Invalid attribute name in CSS selector';

  let i = attrIdent.nextIndex;
  while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
  if (i === trimmed.length) return null;

  const opMatch = trimmed.slice(i).match(/^([~|^$*]?=)/);
  if (!opMatch) return 'Invalid attribute operator in CSS selector';
  i += opMatch[1].length;

  while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
  if (i >= trimmed.length) return 'Missing attribute value in CSS selector';

  if (trimmed[i] === '"' || trimmed[i] === "'") {
    const closeQuote = findClosingCssQuote(trimmed, i);
    if (closeQuote === -1) {
      return 'Unclosed attribute value quote in CSS selector';
    }
    i = closeQuote + 1;
  } else {
    const valueStart = i;
    while (i < trimmed.length) {
      if (trimmed[i] === '\\') {
        if (i + 1 >= trimmed.length) {
          return 'Invalid escape in attribute selector';
        }
        i += 2;
        continue;
      }
      if (/[\s"'`=\]<>]/.test(trimmed[i])) break;
      i++;
    }
    if (i === valueStart) return 'Invalid attribute value in CSS selector';
  }

  const remainder = trimmed.slice(i).trim();
  if (remainder && !/^[iIsS]$/.test(remainder)) {
    return 'Unexpected token in attribute selector';
  }
  return null;
}

function validateSelectorList(
  input: string,
  allowLeadingCombinator: boolean,
): string | null {
  const split = splitTopLevelCommas(input);
  if ('error' in split) return split.error;

  for (const rawPart of split.parts) {
    const part = rawPart.trim();
    if (!part) return 'Empty selector in CSS selector list';

    let i = 0;
    let expectingOperand = true;
    let sawToken = false;

    while (i < part.length) {
      const ch = part[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }

      if (ch === '>' || ch === '+' || ch === '~') {
        if (expectingOperand) {
          if (allowLeadingCombinator && !sawToken) {
            sawToken = true;
            expectingOperand = true;
            i++;
            continue;
          }
          return 'Unexpected combinator in CSS selector';
        }
        expectingOperand = true;
        i++;
        continue;
      }

      const atCompoundStart = i === 0 || /[\s>+~]/.test(part[i - 1]);

      if (ch === '*') {
        if (!atCompoundStart) return 'Unexpected universal selector';
        expectingOperand = false;
        sawToken = true;
        i++;
        continue;
      }

      if (ch === '.' || ch === '#') {
        const ident = consumeCssIdentifier(part, i + 1);
        if (!ident) {
          return ch === '.' ? 'Invalid class selector' : 'Invalid ID selector';
        }
        i = ident.nextIndex;
        expectingOperand = false;
        sawToken = true;
        continue;
      }

      if (ch === '[') {
        const closeBracket = findMatchingBracket(part, i);
        if (closeBracket === -1) {
          return 'Unbalanced square brackets in CSS selector';
        }
        const attrError = validateAttributeSelector(
          part.slice(i + 1, closeBracket),
        );
        if (attrError) return attrError;
        i = closeBracket + 1;
        expectingOperand = false;
        sawToken = true;
        continue;
      }

      if (ch === ':') {
        let j = i + 1;
        if (part[j] === ':') j++;
        const pseudoIdent = consumeCssIdentifier(part, j);
        if (!pseudoIdent) return 'Invalid pseudo-selector in CSS selector';
        const pseudoName = part.slice(j, pseudoIdent.nextIndex).toLowerCase();
        j = pseudoIdent.nextIndex;
        if (part[j] === '(') {
          const closeParen = findMatchingParen(part, j);
          if (closeParen === -1) {
            return 'Unbalanced parentheses in CSS selector';
          }
          const arg = part.slice(j + 1, closeParen).trim();
          if (!arg) return 'Empty pseudo-selector argument in CSS selector';
          if (
            pseudoName === 'is' ||
            pseudoName === 'where' ||
            pseudoName === 'not' ||
            pseudoName === 'matches'
          ) {
            const innerErr = validateSelectorList(arg, false);
            if (innerErr) return innerErr;
          } else if (pseudoName === 'has') {
            const innerErr = validateSelectorList(arg, true);
            if (innerErr) return innerErr;
          }
          j = closeParen + 1;
        }
        i = j;
        expectingOperand = false;
        sawToken = true;
        continue;
      }

      const typeIdent = consumeCssIdentifier(part, i);
      if (!typeIdent || !atCompoundStart) {
        return 'Invalid token in CSS selector';
      }
      i = typeIdent.nextIndex;
      expectingOperand = false;
      sawToken = true;
    }

    if (expectingOperand || !sawToken) {
      return 'Incomplete CSS selector';
    }
  }

  return null;
}

type ParsedDocument = ReturnType<typeof parseHTML>['document'];

const SELECTOR_PROBE_DOCUMENT: ParsedDocument = parseHTML(
  '<div><article><p class="probe">ok</p></article></div>',
).document;

function normalizeCssSelectorSyntax(
  selector: string,
): CssSelectorValidationResult {
  const normalized = selector.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return { valid: true, normalized: '' };
  }
  if (normalized.length > MAX_CSS_SELECTOR_LENGTH) {
    return {
      valid: false,
      error: `CSS selector must be ${MAX_CSS_SELECTOR_LENGTH} characters or fewer`,
    };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    return {
      valid: false,
      error: 'CSS selector contains invalid control characters',
    };
  }

  const syntaxError = validateSelectorList(normalized, false);
  if (syntaxError) {
    return { valid: false, error: syntaxError };
  }

  return { valid: true, normalized };
}

export function validateCssSelector(
  selector: string,
): CssSelectorValidationResult {
  const syntaxResult = normalizeCssSelectorSyntax(selector);
  if (!syntaxResult.valid || !syntaxResult.normalized) {
    return syntaxResult;
  }

  try {
    SELECTOR_PROBE_DOCUMENT.querySelectorAll(syntaxResult.normalized);
  } catch {
    return { valid: false, error: 'Invalid CSS selector syntax' };
  }

  return syntaxResult;
}

function normalizeContent(
  html: string,
  baseUrl: string,
  originalUrl?: string,
): string {
  return sanitizeContent(html, baseUrl, originalUrl);
}

type ParsedElement = ReturnType<ParsedDocument['querySelectorAll']>[number];

const INLINE_HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)(?:\s*!important)?\s*(?:;|$)/i;

const PRUNED_EXTRACTION_TAGS = new Set([
  'nav',
  'button',
  'form',
  'select',
  'label',
]);

function hasInlineHiddenStyle(element: ParsedElement): boolean {
  const style = element.getAttribute('style');
  return Boolean(style && INLINE_HIDDEN_STYLE_RE.test(style));
}

function isPrunedExtractionElement(element: ParsedElement): boolean {
  if (element.hasAttribute('hidden')) return true;
  const ariaHidden = element.getAttribute('aria-hidden');
  if (ariaHidden && ariaHidden.trim().toLowerCase() === 'true') {
    return true;
  }
  if (hasInlineHiddenStyle(element)) return true;

  const tagName = (element.tagName || '').toLowerCase();
  if (tagName === 'dialog' && !element.hasAttribute('open')) {
    return true;
  }
  if (PRUNED_EXTRACTION_TAGS.has(tagName)) {
    return true;
  }
  const role = element.getAttribute('role');
  if (role && role.trim().toLowerCase() === 'navigation') {
    return true;
  }
  return false;
}

function hasExcludedExtractionAncestor(element: ParsedElement): boolean {
  let current: ParsedElement | null = element;
  while (current) {
    const tag = (current.tagName || '').toLowerCase();
    if (tag === 'html' || tag === 'body') {
      break;
    }
    if (isPrunedExtractionElement(current)) {
      return true;
    }
    current = (current.parentElement as ParsedElement | null) ?? null;
  }
  return false;
}

function pruneExtractedSubtree(parent: ParsedElement): void {
  for (const child of Array.from(parent.children) as ParsedElement[]) {
    if (isPrunedExtractionElement(child)) {
      child.remove();
    } else {
      pruneExtractedSubtree(child);
    }
  }
}

function filterTopLevelMatches<T extends { parentNode: unknown }>(
  matches: T[],
): T[] {
  if (matches.length <= 1) return matches;
  const matchSet = new Set<unknown>(matches);
  return matches.filter((candidate) => {
    let ancestor = candidate.parentNode;
    while (ancestor) {
      if (matchSet.has(ancestor)) {
        return false;
      }
      ancestor = (ancestor as { parentNode?: unknown }).parentNode ?? null;
    }
    return true;
  });
}

function extractFromDocumentWithCssSelector(
  document: ParsedDocument,
  pageUrl: string,
  cssSelector: string,
  resolveTitle: () => string,
): { title: string; content: string } | null {
  const validation = normalizeCssSelectorSyntax(cssSelector);
  if (!validation.valid || !validation.normalized) {
    return null;
  }

  try {
    const matches = Array.from(
      document.querySelectorAll(validation.normalized),
    ).filter((candidate) => !hasExcludedExtractionAncestor(candidate));
    if (matches.length === 0) {
      return null;
    }

    const topLevelMatches = filterTopLevelMatches(matches);
    const combinedHtml = topLevelMatches
      .map((element) => {
        const clone = element.cloneNode(true) as ParsedElement;
        pruneExtractedSubtree(clone);
        return clone.outerHTML || clone.innerHTML || '';
      })
      .filter(Boolean)
      .join('\n');
    if (!combinedHtml.trim()) {
      return null;
    }

    const content = normalizeContent(combinedHtml, pageUrl);
    if (
      !content.trim() ||
      isCloudflareChallenge(content) ||
      isGarbageContent(content)
    ) {
      return null;
    }

    return {
      title: resolveTitle(),
      content,
    };
  } catch {
    return null;
  }
}

export function extractWithCssSelector(
  html: string,
  pageUrl: string,
  cssSelector: string,
): { title: string; content: string } | null {
  const validation = normalizeCssSelectorSyntax(cssSelector);
  if (!validation.valid || !validation.normalized) {
    return null;
  }

  try {
    const { document } = parseHTML(html);
    return extractFromDocumentWithCssSelector(
      document,
      pageUrl,
      validation.normalized,
      () => extractTitleFromHtml(html, ''),
    );
  } catch {
    return null;
  }
}

function extractFromDocumentWithReadability(
  document: ParsedDocument,
  pageUrl: string,
  originalUrl?: string,
): { title: string; content: string } | null {
  try {
    const reader = new Readability(document);
    const article = reader.parse();
    if (!article || !article.content) return null;
    return {
      title: article.title || '',
      content: normalizeContent(article.content, pageUrl, originalUrl),
    };
  } catch {
    return null;
  }
}

function extractWithReadability(
  html: string,
  pageUrl: string,
  originalUrl?: string,
): { title: string; content: string } | null {
  try {
    const { document } = parseHTML(html);
    return extractFromDocumentWithReadability(document, pageUrl, originalUrl);
  } catch {
    return null;
  }
}

export async function fetchPublisherArticle(
  url: string,
  proxyBaseUrl?: string,
  cssSelector?: string | null,
): Promise<PublisherArticleResult | null> {
  const page = await fetchPage(url, 12000, proxyBaseUrl, undefined, {
    captureDiagnostics: true,
    throwOnRetryable: true,
  });
  if (!page) return null;
  if (isCloudflareChallenge(page.html)) {
    recordPublisherFailure({
      error: 'Publisher returned a challenge page',
      retryable: false,
      permanent: true,
      reason: 'challenge',
    });
    return null;
  }

  let document: ParsedDocument;
  try {
    ({ document } = parseHTML(page.html));
  } catch (error) {
    recordPublisherFailure({
      error: 'Failed to extract full text from publisher',
      retryable: false,
      permanent: true,
      reason: 'empty_extraction',
      cause: error,
    });
    return null;
  }

  const cleanedHtml = stripHtmlComments(page.html);
  const lowerHtml = toAsciiLowerCase(cleanedHtml);
  const imageUrl = extractImageFromLower(cleanedHtml, lowerHtml, page.url);
  const trimmedSelector = cssSelector?.trim() || '';
  const selectorParsed = trimmedSelector
    ? extractFromDocumentWithCssSelector(
        document,
        page.url,
        trimmedSelector,
        () => extractTitleFromLower(cleanedHtml, lowerHtml, ''),
      )
    : null;
  if (
    selectorParsed &&
    plainTextLength(selectorParsed.content) >= MIN_EXTRACTED_ARTICLE_TEXT_LENGTH
  ) {
    return { ...selectorParsed, imageUrl, selectorMatched: true };
  }

  const readabilityParsed = extractFromDocumentWithReadability(
    document,
    page.url,
  );
  const readabilityValid = Boolean(
    readabilityParsed &&
    readabilityParsed.content.trim() &&
    !isCloudflareChallenge(readabilityParsed.content) &&
    !isGarbageContent(readabilityParsed.content),
  );

  if (selectorParsed) {
    if (
      readabilityValid &&
      readabilityParsed &&
      plainTextLength(readabilityParsed.content) >= MIN_CSS_SELECTOR_TEXT_LENGTH
    ) {
      return { ...readabilityParsed, imageUrl, selectorMatched: false };
    }
    return { ...selectorParsed, imageUrl, selectorMatched: true };
  }

  if (!readabilityParsed || !readabilityParsed.content.trim()) {
    recordPublisherFailure({
      error: 'Failed to extract full text from publisher',
      retryable: false,
      permanent: true,
      reason: 'empty_extraction',
    });
    return null;
  }
  if (isCloudflareChallenge(readabilityParsed.content)) {
    recordPublisherFailure({
      error: 'Publisher returned a challenge page',
      retryable: false,
      permanent: true,
      reason: 'challenge',
    });
    return null;
  }
  if (isGarbageContent(readabilityParsed.content)) {
    recordPublisherFailure({
      error: 'Failed to extract full text from publisher',
      retryable: false,
      permanent: true,
      reason: 'empty_extraction',
    });
    return null;
  }

  return { ...readabilityParsed, imageUrl, selectorMatched: false };
}

export async function fetchPublisherArticleDetailed(
  url: string,
  proxyBaseUrl?: string,
  cssSelector?: string | null,
  options: { now?: number } = {},
) {
  const { value, failure } = await withPublisherFetchDiagnostics(
    () => fetchPublisherArticle(url, proxyBaseUrl, cssSelector),
    options,
  );
  return { article: value, failure };
}

function extractWithFallback(
  html: string,
  pageUrl: string,
  fallbackTitle: string,
  originalUrl?: string,
): { title: string; content: string; imageUrl?: string } | null {
  const title = extractTitleFromHtml(html, fallbackTitle);
  const imageUrl = extractImageFromHtml(html, pageUrl);
  const extractedHtml = extractCandidateHtml(html);
  const content = normalizeContent(extractedHtml, pageUrl, originalUrl);
  if (!content.trim()) return null;
  return { title, content, imageUrl };
}

export function isGarbageContent(content: string): boolean {
  if (isCloudflareChallenge(content)) return true;
  const text = stripTags(content).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text) return true;
  const garbageIndicators = [
    'google search',
    'google webcache',
    'was not found on this server',
    '404 not found',
    'page not found',
    'cache miss',
    'access denied',
    '403 forbidden',
    'enable javascript and cookies to continue',
    'please enable cookies',
    'target url returned error',
    'warning: target url returned error',
  ];
  for (const indicator of garbageIndicators) {
    if (
      text === indicator ||
      (text.length < 600 &&
        (text.startsWith(indicator + ' ') || text.includes(indicator)))
    ) {
      return true;
    }
  }
  return false;
}

function extractFromSnapshotPage(
  html: string,
  pageUrl: string,
  fallbackTitle: string,
  originalUrl?: string,
  useHtmlTitleFallback = true,
): ArchivedArticle | null {
  if (isCloudflareChallenge(html)) return null;
  const readabilityFallbackTitle = useHtmlTitleFallback
    ? extractTitleFromHtml(html, fallbackTitle)
    : fallbackTitle;
  const imageUrl = extractImageFromHtml(html, pageUrl);

  // Try Readability first for clean extraction
  const readability = extractWithReadability(html, pageUrl, originalUrl);
  if (readability?.content && !isGarbageContent(readability.content)) {
    return {
      archiveUrl: pageUrl,
      title: readability.title || readabilityFallbackTitle,
      content: readability.content,
      imageUrl,
    };
  }

  // Fallback to regex extraction
  const fallback = extractWithFallback(
    html,
    pageUrl,
    fallbackTitle,
    originalUrl,
  );
  if (fallback && !isGarbageContent(fallback.content)) {
    return {
      archiveUrl: pageUrl,
      title: fallback.title,
      content: fallback.content,
      imageUrl: fallback.imageUrl,
    };
  }

  return null;
}

type MirrorProbeCallbacks = {
  cancelSignal: AbortSignal;
  onFound: (article: ArchivedArticle) => void;
  onChallenge: () => void;
};

async function tryArchiveMirror(
  mirror: string,
  originalUrl: string,
  fallbackTitle: string,
  deadline: AbortSignal,
  callbacks: MirrorProbeCallbacks,
): Promise<ArchivedArticle | null> {
  const searchUrl = `${mirror}/${originalUrl}`;
  const searchPage = await fetchPage(
    searchUrl,
    MIRROR_REQUEST_TIMEOUT_MS,
    undefined,
    deadline,
  );
  if (!searchPage || callbacks.cancelSignal.aborted) {
    return null;
  }

  // If it's a direct snapshot page, extract content immediately
  if (isArchiveSnapshotPage(searchPage.html)) {
    const result = extractFromSnapshotPage(
      searchPage.html,
      searchPage.url,
      fallbackTitle,
      originalUrl,
    );
    if (result) {
      callbacks.onFound(result);
      return result;
    }
    return null;
  }

  // If it's a challenge page, skip this mirror and record challenge
  if (isCloudflareChallenge(searchPage.html)) {
    callbacks.onChallenge();
    return null;
  }

  // If it's a search results page, parse snapshot IDs and probe with bounded concurrency
  if (
    isArchiveSearchPage(searchPage.html) ||
    searchPage.html.includes('archive.')
  ) {
    const snapshotUrls = extractSnapshotIdsFromSearchPage(
      searchPage.html,
      mirror,
    );
    if (snapshotUrls.length === 0) {
      // An empty result applies to this mirror only; peer mirrors may have snapshots.
      return null;
    }

    const candidates = snapshotUrls.slice(0, MAX_SNAPSHOTS_PER_MIRROR);
    const snapshotController = new AbortController();
    const snapshotDeadline = AbortSignal.any([
      deadline,
      snapshotController.signal,
    ]);

    let nextSnapshotIndex = 0;
    let foundArticle: ArchivedArticle | null = null;
    let reportedChallenge = false;

    const workerCount = Math.min(SNAPSHOT_CONCURRENCY, candidates.length);
    const snapshotWorkers = Array.from({ length: workerCount }, async () => {
      while (!snapshotDeadline.aborted) {
        const index = nextSnapshotIndex++;
        if (index >= candidates.length) {
          break;
        }

        const snapshotPage = await fetchPage(
          candidates[index],
          MIRROR_REQUEST_TIMEOUT_MS,
          undefined,
          snapshotDeadline,
        );
        if (
          !snapshotPage ||
          snapshotController.signal.aborted ||
          callbacks.cancelSignal.aborted
        ) {
          continue;
        }

        if (isArchiveSnapshotPage(snapshotPage.html)) {
          const result = extractFromSnapshotPage(
            snapshotPage.html,
            snapshotPage.url,
            fallbackTitle,
            originalUrl,
          );
          if (result) {
            foundArticle ??= result;
            callbacks.onFound(result);
            snapshotController.abort();
            return;
          }
        }

        // Cancel remaining snapshot requests for this mirror on challenge
        if (isCloudflareChallenge(snapshotPage.html)) {
          if (!reportedChallenge) {
            reportedChallenge = true;
            callbacks.onChallenge();
          }
          snapshotController.abort();
          return;
        }
      }
    });

    await Promise.all(snapshotWorkers);
    return foundArticle;
  }

  return null;
}

async function probeArchiveMirrors(
  originalUrl: string,
  fallbackTitle: string,
): Promise<ArchivedArticle | null> {
  const mirrorController = new AbortController();
  const mirrorDeadline = AbortSignal.any([
    mirrorController.signal,
    AbortSignal.timeout(MIRROR_DEADLINE_MS),
  ]);

  let nextMirrorIndex = 0;
  let challengeCount = 0;
  let winningArticle: ArchivedArticle | null = null;

  const callbacks: MirrorProbeCallbacks = {
    cancelSignal: mirrorController.signal,
    onFound(article) {
      winningArticle ??= article;
      mirrorController.abort();
    },
    onChallenge() {
      challengeCount += 1;
      if (challengeCount >= MIRROR_CHALLENGE_LIMIT) {
        mirrorController.abort();
      }
    },
  };

  const workerCount = Math.min(MIRROR_CONCURRENCY, ARCHIVE_MIRRORS.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!mirrorDeadline.aborted) {
      const index = nextMirrorIndex++;
      if (index >= ARCHIVE_MIRRORS.length) {
        break;
      }

      await tryArchiveMirror(
        ARCHIVE_MIRRORS[index],
        originalUrl,
        fallbackTitle,
        mirrorDeadline,
        callbacks,
      );
    }
  });

  await Promise.all(workers);
  return winningArticle;
}

async function tryJinaAi(
  originalUrl: string,
  fallbackTitle: string,
): Promise<ArchivedArticle | null> {
  try {
    const normalizedOriginal = /^https?:\/\//i.test(originalUrl)
      ? originalUrl
      : `https://${originalUrl}`;
    const jinaUrl = `https://r.jina.ai/${normalizedOriginal}`;
    const { response } = await fetchSafe(
      jinaUrl,
      {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
        },
        signal: AbortSignal.timeout(JINA_TIMEOUT_MS),
      },
      {
        maxBytes: MAX_HTML_RESPONSE_BYTES,
        allowedContentTypes: ['text/plain', 'text/markdown', 'text/html'],
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const text = await readResponseText(response, MAX_HTML_RESPONSE_BYTES);
    if (!text.trim() || isJinaErrorPayload(text)) return null;

    // Parse jina.ai markdown format
    const titleMatch = text.match(/^Title:\s*(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : fallbackTitle;
    if (
      /^(?:just a moment|attention required|access denied|security check|403 forbidden|404 not found)/i.test(
        title,
      )
    ) {
      return null;
    }

    // Extract markdown content after "Markdown Content:"
    const contentMatch = text.match(/Markdown Content:\s*\n?([\s\S]+)$/i);
    let content = '';
    if (contentMatch) {
      content = contentMatch[1].trim();
    } else {
      // Fallback: use everything after the metadata
      content = text
        .replace(/^Title:.*$/gm, '')
        .replace(/^URL Source:.*$/gm, '')
        .replace(/^Published Time:.*$/gm, '')
        .replace(/^Warning:.*$/gm, '')
        .replace(/^Markdown Content:.*$/gm, '')
        .trim();
    }

    if (!content || isJinaErrorPayload(content)) {
      return null;
    }

    // Convert markdown-like content to HTML
    const htmlContent = formatContent(content, normalizedOriginal);
    if (isGarbageContent(htmlContent)) {
      return null;
    }

    return {
      archiveUrl: jinaUrl,
      title,
      content: htmlContent,
    };
  } catch {
    return null;
  }
}

export async function fetchArchivedArticle(
  originalUrl: string,
  fallbackTitle: string,
  proxyBaseUrl?: string,
): Promise<ArchivedArticle | null> {
  try {
    // Validate before sending the URL to an archive mirror or extraction
    // service, and again before fetching the original after redirects.
    await assertPublicNetworkUrl(originalUrl);
  } catch {
    return null;
  }

  // 1. Probe archive mirrors concurrently with a bounded mirror deadline
  const mirrorResult = await probeArchiveMirrors(originalUrl, fallbackTitle);
  if (mirrorResult) {
    return mirrorResult;
  }

  // 2. Fallback: jina.ai content extraction (often bypasses paywalls)
  const jinaResult = await tryJinaAi(originalUrl, fallbackTitle);
  if (jinaResult) {
    return jinaResult;
  }

  // 3. Last resort: fetch original directly with Readability
  const originalPage = await fetchPage(originalUrl, 8_000, proxyBaseUrl);
  if (originalPage) {
    return extractFromSnapshotPage(
      originalPage.html,
      originalPage.url,
      fallbackTitle,
      originalUrl,
      false,
    );
  }

  return null;
}
