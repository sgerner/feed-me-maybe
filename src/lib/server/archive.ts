import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import {
  MIN_CSS_SELECTOR_TEXT_LENGTH,
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import {
  decodeHtmlBytes,
  decodeHtmlEntities,
  findTagEnd,
  formatContent,
  isHtmlOpenTagDelimiter,
  isHtmlWhitespace,
  isUsableImageSrc,
  parseOpeningTagAttributes,
  parseSrcsetCandidates,
  sanitizeHtml as sanitizeContent,
  scanNamedOpeningTags,
  serializeSrcsetCandidates,
  skipHtmlProlog,
  stripDoctypeDeclarations,
  stripHtmlComments,
  toAsciiLowerCase,
} from '#lib/utils/format.ts';
import * as fetcherModule from './feed/fetcher.ts';
import {
  applyCustomHeadersToRecord,
  isSameHttpOrigin,
} from '#lib/server/feed-auth.ts';
import {
  BROWSER_USER_AGENT,
  MAX_HTML_RESPONSE_BYTES,
  SafeFetchError,
  assertPublicNetworkUrl,
  fetchSafe,
  readResponseText,
  validatePublicUrl,
} from './network.ts';
import { stripHtml } from './normalization.ts';
import {
  PublisherFetchError,
  capturePublisherFetchFailure,
  getPublisherDiagnosticsNow,
  isRetryablePublisherHttpStatus,
  recordPublisherFailure,
  type PublisherFetchFailure,
  type PublisherFetchFailureReason,
} from './publisher-fetch-context.ts';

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

export type PublisherArticleRequestOptions = {
  removeSelector?: string | null;
  feedOrigin?: string;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
};

type OutboundHeaderOptions = {
  userAgent?: string;
  authorization?: string;
  cookie?: string;
  customHeaders?: Record<string, string>;
};

export { isSameHttpOrigin as isSamePublisherOrigin };

function resolvePublisherRequestAuth(
  targetUrl: string,
  proxyBaseUrl: string | undefined,
  options?: Omit<PublisherArticleRequestOptions, 'removeSelector'>,
): {
  effectiveProxyBaseUrl: string | undefined;
  headerOptions: OutboundHeaderOptions | undefined;
} {
  if (!options) {
    return {
      effectiveProxyBaseUrl: proxyBaseUrl,
      headerOptions: undefined,
    };
  }
  const allowCredentials =
    !options.feedOrigin || isSameHttpOrigin(targetUrl, options.feedOrigin);
  const authorization = allowCredentials
    ? options.authorization?.trim() || undefined
    : undefined;
  const cookie = allowCredentials
    ? options.cookie?.trim() || undefined
    : undefined;
  const customHeaders =
    allowCredentials &&
    options.customHeaders &&
    Object.keys(options.customHeaders).length > 0
      ? { ...options.customHeaders }
      : undefined;
  const userAgent = options.userAgent?.trim() || undefined;
  const effectiveProxyBaseUrl =
    authorization || cookie || customHeaders ? undefined : proxyBaseUrl;
  const headerOptions =
    authorization || cookie || customHeaders || userAgent
      ? {
          ...(userAgent ? { userAgent } : {}),
          ...(authorization ? { authorization } : {}),
          ...(cookie ? { cookie } : {}),
          ...(customHeaders ? { customHeaders } : {}),
        }
      : undefined;
  return { effectiveProxyBaseUrl, headerOptions };
}

function buildHeaders(options?: OutboundHeaderOptions): HeadersInit {
  const headers: Record<string, string> = {
    'User-Agent': options?.userAgent?.trim() || BROWSER_USER_AGENT,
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
    ...(options?.authorization ? { Authorization: options.authorization } : {}),
    ...(options?.cookie ? { Cookie: options.cookie } : {}),
  };
  applyCustomHeadersToRecord(headers, options?.customHeaders, {
    hasAuthorization: Boolean(options?.authorization),
  });
  return headers;
}

export {
  MIN_CSS_SELECTOR_TEXT_LENGTH,
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
  PublisherFetchError,
  capturePublisherFetchFailure,
  isRetryablePublisherHttpStatus,
  type PublisherFetchFailure,
  type PublisherFetchFailureReason,
};

export type PublisherArticleResult = {
  title: string;
  content: string;
  author?: string;
  summary?: string;
  finalUrl?: string;
  imageUrl?: string;
  selectorMatched?: boolean;
  removedSelectorMatched?: boolean;
  retryable?: boolean;
  retryAt?: number;
  httpStatus?: number;
  ssrfBlocked?: boolean;
  error?: string;
};

type FetchPageResult =
  | { ok: true; url: string; html: string; challengeDetected?: boolean }
  | {
      ok: false;
      error: string;
      retryable: boolean;
      httpStatus?: number;
      retryAt?: number;
      ssrfBlocked?: boolean;
      reason?: PublisherFetchFailureReason;
      challengeDetected?: boolean;
      cause?: unknown;
    };

function hasChallengeResponseHeader(headers: Headers): boolean {
  const cfMitigated = headers.get('cf-mitigated');
  if (!cfMitigated) return false;
  return cfMitigated
    .split(',')
    .some((token) => token.trim().toLowerCase() === 'challenge');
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
    const retryable = error.retryable;
    return {
      error: error.message || 'Publisher request failed',
      retryable,
      permanent: !retryable,
      ...(error.httpStatus !== undefined
        ? { httpStatus: error.httpStatus }
        : {}),
      ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
      ...(error.ssrfBlocked ? { ssrfBlocked: true } : {}),
      reason: error.ssrfBlocked
        ? 'blocked_fetch'
        : error.httpStatus !== undefined
          ? 'http_error'
          : 'network_error',
      cause: error,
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
        cause: error,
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
      reason: 'blocked_fetch',
      ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
      cause: error,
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

export async function withPublisherFetchDiagnostics<T>(
  fn: () => Promise<T>,
  options: { now?: number | (() => number) } = {},
): Promise<{ value: T | null; failure?: PublisherFetchFailure }> {
  let caughtError: unknown;
  let hasError = false;
  const { value, failure } = await capturePublisherFetchFailure(async () => {
    try {
      return await fn();
    } catch (error) {
      hasError = true;
      caughtError = error;
      return null;
    }
  }, options);
  if (hasError) {
    return {
      value: null,
      failure: failure ?? classifyPublisherFetchException(caughtError),
    };
  }
  return { value, failure: failure ?? undefined };
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  const now = getPublisherDiagnosticsNow();
  if (
    'readRetryAt' in fetcherModule &&
    typeof fetcherModule.readRetryAt === 'function'
  ) {
    return fetcherModule.readRetryAt(value, now);
  }
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const time = /^\d+$/.test(trimmed)
    ? now + Number(trimmed) * 1000
    : Date.parse(trimmed);
  return Number.isSafeInteger(time) ? time : undefined;
}

function isRetryableHttpStatus(status: number): boolean {
  return isRetryablePublisherHttpStatus(status);
}

async function fetchPage(
  url: string,
  timeoutMs = 15000,
  proxyBaseUrl?: string,
  deadline?: AbortSignal,
  headerOptions?: OutboundHeaderOptions,
): Promise<FetchPageResult> {
  if (deadline?.aborted) {
    return {
      ok: false,
      error: 'Aborted',
      retryable: true,
      reason: 'timeout',
    };
  }
  try {
    const sensitiveHeaders = headerOptions?.customHeaders
      ? Object.keys(headerOptions.customHeaders)
      : undefined;
    const { response, finalUrl } = await fetchSafe(
      url,
      {
        headers: buildHeaders(headerOptions),
        signal: deadline
          ? AbortSignal.any([deadline, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      },
      {
        proxyBaseUrl,
        maxBytes: MAX_HTML_RESPONSE_BYTES,
        allowedContentTypes: ['text/html', 'application/xhtml+xml'],
        ...(sensitiveHeaders && sensitiveHeaders.length > 0
          ? { sensitiveHeaders }
          : {}),
      },
    );
    const challengeDetected = hasChallengeResponseHeader(response.headers);
    if (!response.ok) {
      if (challengeDetected) {
        const error = 'Publisher returned a bot challenge page';
        recordPublisherFailure({
          error,
          retryable: false,
          permanent: true,
          reason: 'challenge',
          httpStatus: response.status,
        });
        await response.body?.cancel();
        return {
          ok: false,
          error,
          httpStatus: response.status,
          retryable: false,
          reason: 'challenge',
          challengeDetected: true,
        };
      }
      const retryable = isRetryableHttpStatus(response.status);
      const retryAt = retryable
        ? parseRetryAfterHeader(response.headers.get('retry-after'))
        : undefined;
      const error = `Publisher returned HTTP ${response.status}`;
      recordPublisherFailure({
        error,
        retryable,
        permanent: !retryable,
        reason: 'http_error',
        httpStatus: response.status,
        ...(retryAt !== undefined ? { retryAt } : {}),
      });
      await response.body?.cancel();
      return {
        ok: false,
        error,
        httpStatus: response.status,
        retryable,
        reason: 'http_error',
        ...(retryAt !== undefined ? { retryAt } : {}),
      };
    }
    const responseContentType = response.headers.get('content-type') || '';
    const html = await readResponseText(
      response,
      MAX_HTML_RESPONSE_BYTES,
      (bytes) => decodeHtmlBytes(bytes, responseContentType),
    );
    return {
      ok: true,
      url: finalUrl,
      html,
      ...(challengeDetected ? { challengeDetected: true } : {}),
    };
  } catch (err: unknown) {
    const classified = classifyPublisherFetchException(err);
    recordPublisherFailure(classified);
    return {
      ok: false,
      error: classified.error,
      retryable: classified.retryable,
      reason: classified.reason,
      ...(classified.ssrfBlocked ? { ssrfBlocked: true } : {}),
      cause: err,
    };
  }
}

const MAX_ROOT_HTML_TAG_LENGTH = 4096;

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
  const tagStart = skipHtmlProlog(html);
  if (
    tagStart === -1 ||
    !/^<html(?=[\s/>])/i.test(html.slice(tagStart, tagStart + 6))
  ) {
    return false;
  }

  const tagSlice = html.slice(tagStart, tagStart + MAX_ROOT_HTML_TAG_LENGTH);
  const tagEnd = findTagEnd(tagSlice, 5);
  if (tagEnd === -1 || tagEnd <= 5) {
    return false;
  }

  const attrs = parseOpeningTagAttributes(tagSlice.slice(5, tagEnd));
  return attrs.style !== undefined
    ? styleHasBackgroundColor(attrs.style, expectedColor)
    : false;
}

const MAX_CHALLENGE_VISIBLE_TEXT_LENGTH = 1500;
const MAX_GARBAGE_TEXT_LENGTH = 600;

const STRUCTURAL_CHALLENGE_MARKERS = [
  'cf-browser-verification',
  'cf-challenge-running',
  'cf-im-under-attack',
  '__cf_chl_jschl_tk__',
  'cdn-cgi/challenge-platform',
  'challenge-form',
] as const;

const HIGH_CONFIDENCE_CHALLENGE_TITLE_PREFIXES = [
  'just a moment',
  'attention required',
  'one more step',
  'checking your browser',
  'ddos-guard',
] as const;

const SECONDARY_CHALLENGE_TITLE_PREFIXES = [
  'security check',
  'access denied',
  'please wait',
] as const;

const CHALLENGE_PROSE_INDICATORS = [
  'checking your browser',
  'enable javascript and cookies to continue',
  'verify you are a human',
  'please complete the security check',
  'checking if the site connection is secure',
  'ddos protection by cloudflare',
  'why do i have to complete a captcha',
  'performing security verification',
] as const;

const CHALLENGE_TITLE_BODY_CUES = [
  'just a moment',
  'security check',
  'verify',
  'captcha',
  'robot',
  'javascript',
  'cookies',
  'cloudflare',
  'browser',
  'human',
  'challenge',
  'ray id',
  'please wait',
] as const;

const CHALLENGE_STUB_EXACT_TEXTS = [
  'just a moment',
  'just a moment...',
  'attention required',
] as const;

const HIDDEN_ELEMENT_TAG_NAMES = ['script', 'style', 'noscript'] as const;

function stripHiddenHtmlElements(html: string, lowerHtml: string): string {
  let cursor = 0;
  let searchFrom = 0;
  let parts: string[] | null = null;

  while (searchFrom < lowerHtml.length) {
    const openIndex = lowerHtml.indexOf('<', searchFrom);
    if (openIndex === -1) break;

    let matchedTag: (typeof HIDDEN_ELEMENT_TAG_NAMES)[number] | null = null;
    for (const tagName of HIDDEN_ELEMENT_TAG_NAMES) {
      const afterName = openIndex + 1 + tagName.length;
      if (
        lowerHtml.startsWith(tagName, openIndex + 1) &&
        isHtmlOpenTagDelimiter(lowerHtml[afterName])
      ) {
        matchedTag = tagName;
        break;
      }
    }

    if (!matchedTag) {
      searchFrom = openIndex + 1;
      continue;
    }

    parts ??= [];
    if (openIndex > cursor) {
      parts.push(html.slice(cursor, openIndex));
    }

    const openTagEnd = findTagEnd(
      lowerHtml,
      openIndex + 1 + matchedTag.length,
      {
        recoverUnclosedQuotes: true,
      },
    );
    if (openTagEnd === -1) {
      cursor = html.length;
      break;
    }

    const closeTag = findNextCloseTag(lowerHtml, matchedTag, openTagEnd + 1);
    if (!closeTag) {
      cursor = html.length;
      break;
    }

    cursor = closeTag.end;
    searchFrom = closeTag.end;
  }

  if (!parts) return html;
  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join(' ');
}

function matchesChallengeTitlePrefix(
  normalizedTitle: string,
  prefixes: readonly string[],
): boolean {
  if (!normalizedTitle) return false;
  for (const prefix of prefixes) {
    if (normalizedTitle === prefix || normalizedTitle.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function hasShortChallengeProse(normalizedText: string): boolean {
  for (const stub of CHALLENGE_STUB_EXACT_TEXTS) {
    if (normalizedText === stub) {
      return true;
    }
  }

  for (const indicator of CHALLENGE_PROSE_INDICATORS) {
    if (normalizedText.includes(indicator)) {
      return true;
    }
  }

  if (
    normalizedText.includes('one more step') &&
    (normalizedText.includes('security check') ||
      normalizedText.includes('captcha') ||
      normalizedText.includes('human'))
  ) {
    return true;
  }

  if (
    normalizedText.includes('attention required') &&
    (normalizedText.includes('cloudflare') ||
      normalizedText.includes('security check') ||
      normalizedText.includes('captcha'))
  ) {
    return true;
  }

  return false;
}

function normalizeShortText(text: string, maxLength: number): string | null {
  let result = '';
  let inWhitespace = true;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isSpace =
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c;
    if (isSpace) {
      if (!inWhitespace) {
        inWhitespace = true;
      }
      continue;
    }
    if (inWhitespace && result.length > 0) {
      result += ' ';
      if (result.length >= maxLength) return null;
    }
    inWhitespace = false;
    result +=
      code >= 0x41 && code <= 0x5a ? String.fromCharCode(code | 0x20) : text[i];
    if (result.length >= maxLength) return null;
  }

  return result;
}

export function isCloudflareChallenge(html: string): boolean {
  // Actual archive snapshots have <html style="background-color:#EEEEEE">
  // Challenge pages have plain <html> with challenge text
  if (hasRootHtmlBackgroundColor(html, '#EEEEEE')) {
    return false;
  }

  const withoutComments = stripHtmlComments(html);
  const lowerWithoutComments = toAsciiLowerCase(withoutComments);

  const titleRange = findFirstClosedTagInnerRange(
    lowerWithoutComments,
    'title',
  );
  const normalizedTitle =
    titleRange && titleRange.end > titleRange.start
      ? decodeHtmlEntities(
          stripTags(withoutComments.slice(titleRange.start, titleRange.end)),
        )
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase()
      : '';

  const hasHighConfidenceTitle = matchesChallengeTitlePrefix(
    normalizedTitle,
    HIGH_CONFIDENCE_CHALLENGE_TITLE_PREFIXES,
  );
  const hasSecondaryChallengeTitle = matchesChallengeTitlePrefix(
    normalizedTitle,
    SECONDARY_CHALLENGE_TITLE_PREFIXES,
  );
  const hasChallengeTitle =
    hasHighConfidenceTitle || hasSecondaryChallengeTitle;

  const visibleHtml = stripHiddenHtmlElements(
    withoutComments,
    lowerWithoutComments,
  );
  const visibleText = decodeHtmlEntities(stripTags(visibleHtml))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const isShortPage = visibleText.length <= MAX_CHALLENGE_VISIBLE_TEXT_LENGTH;

  if (isShortPage || hasChallengeTitle) {
    for (const marker of STRUCTURAL_CHALLENGE_MARKERS) {
      if (lowerWithoutComments.includes(marker)) {
        return true;
      }
    }
  }

  if (!isShortPage) {
    return false;
  }

  if (hasShortChallengeProse(visibleText)) {
    return true;
  }

  if (hasChallengeTitle) {
    if (hasHighConfidenceTitle && visibleText.length === 0) {
      return true;
    }
    for (const cue of CHALLENGE_TITLE_BODY_CUES) {
      if (visibleText.includes(cue)) {
        return true;
      }
    }
  }

  return false;
}

const JINA_WARNING_PREFIX = 'warning:';
const JINA_TITLE_PREFIX = 'title:';
const JINA_MARKDOWN_CONTENT_PREFIX = 'markdown content:';
const JINA_WARNING_ERROR_PHRASE_RE = /^target url returned error\b/i;
const JINA_WARNING_ERROR_TOKEN_RE =
  /\b(?:401|403|404|429|5\d\d|captcha|cloudflare|challenge|blocked|access denied|forbidden)\b/i;
const JINA_ERROR_TITLE_PREFIXES = [
  'just a moment',
  'attention required',
  'access denied',
  'security check',
  'one more step',
  'checking your browser',
  '403 forbidden',
  '404 not found',
] as const;

export function isJinaErrorPayload(text: string): boolean {
  let lineStart = 0;
  let seenTitle = false;
  let markdownBodyStart = -1;

  while (lineStart < text.length) {
    const newlineIndex = text.indexOf('\n', lineStart);
    let lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    while (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 0x0d) {
      lineEnd -= 1;
    }

    const lineLength = lineEnd - lineStart;
    if (lineLength > 0) {
      const firstCharLower = text.charCodeAt(lineStart) | 0x20;

      if (
        lineLength >= JINA_WARNING_PREFIX.length &&
        firstCharLower === 0x77 &&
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
      } else if (
        markdownBodyStart === -1 &&
        !seenTitle &&
        lineLength >= JINA_TITLE_PREFIX.length &&
        firstCharLower === 0x74 &&
        text
          .slice(lineStart, lineStart + JINA_TITLE_PREFIX.length)
          .toLowerCase() === JINA_TITLE_PREFIX
      ) {
        seenTitle = true;
        const titleBody = text
          .slice(lineStart + JINA_TITLE_PREFIX.length, lineEnd)
          .trim()
          .toLowerCase();
        if (matchesChallengeTitlePrefix(titleBody, JINA_ERROR_TITLE_PREFIXES)) {
          return true;
        }
      } else if (
        markdownBodyStart === -1 &&
        lineLength >= JINA_MARKDOWN_CONTENT_PREFIX.length &&
        firstCharLower === 0x6d &&
        text
          .slice(lineStart, lineStart + JINA_MARKDOWN_CONTENT_PREFIX.length)
          .toLowerCase() === JINA_MARKDOWN_CONTENT_PREFIX
      ) {
        markdownBodyStart =
          newlineIndex === -1 ? text.length : newlineIndex + 1;
      }
    }

    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }

  const bodySource =
    markdownBodyStart !== -1 ? text.slice(markdownBodyStart) : text;
  const shortBody = normalizeShortText(bodySource, MAX_GARBAGE_TEXT_LENGTH);
  if (shortBody !== null && shortBody.length > 0) {
    return hasShortChallengeProse(shortBody);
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

function cleanArchiveHtml(html: string): string {
  return stripHtmlComments(stripDoctypeDeclarations(html));
}

function extractMetaContentFromLower(
  html: string,
  lowerHtml: string,
  property: string,
): string | undefined {
  const targetProperty = toAsciiLowerCase(property.trim());
  if (!targetProperty) return undefined;

  let foundContent: string | undefined;
  scanNamedOpeningTags(
    html,
    'meta',
    (attrSource) => {
      if (!attrSource) return;
      const attrs = parseOpeningTagAttributes(attrSource, {
        acceptValue: (name, value) =>
          name !== 'content' || value.trim().length > 0,
      });
      const propName = attrs.property
        ? toAsciiLowerCase(attrs.property.trim())
        : '';
      const metaName = attrs.name ? toAsciiLowerCase(attrs.name.trim()) : '';
      if (propName === targetProperty || metaName === targetProperty) {
        const content = attrs.content?.trim();
        if (content) {
          foundContent = content;
          return false;
        }
      }
    },
    { lowerHtml, recoverUnclosedQuotes: true },
  );

  return foundContent;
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

function stripTags(value: string): string {
  let openIndex = value.indexOf('<');
  if (openIndex === -1) {
    return value;
  }

  let cursor = 0;
  const parts: string[] = [];
  while (openIndex !== -1) {
    const closeIndex = findTagEnd(value, openIndex + 1, {
      recoverUnclosedQuotes: true,
    });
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

    const closeAngle = findTagEnd(lowerHtml, afterName, {
      recoverUnclosedQuotes: true,
    });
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
    while (cursor < lowerHtml.length && isHtmlWhitespace(lowerHtml[cursor])) {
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
  if (ogTitle) return ogTitle;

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
  const cleaned = cleanArchiveHtml(html);
  return extractTitleFromLower(cleaned, toAsciiLowerCase(cleaned), fallback);
}

function extractCandidateHtmlFromLower(
  cleaned: string,
  lowerCleaned: string,
): string {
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

function isNonAsciiCssIdentCodePoint(cp: number): boolean {
  return (
    cp === 0x00b7 ||
    (cp >= 0x00c0 && cp <= 0x00d6) ||
    (cp >= 0x00d8 && cp <= 0x00f6) ||
    (cp >= 0x00f8 && cp <= 0x037d) ||
    (cp >= 0x037f && cp <= 0x1fff) ||
    (cp >= 0x200c && cp <= 0x200d) ||
    (cp >= 0x203f && cp <= 0x2040) ||
    (cp >= 0x2070 && cp <= 0x218f) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) ||
    cp >= 0x10000
  );
}

function isCssIdentStartCodePoint(cp: number): boolean {
  return (
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) ||
    cp === 0x5f ||
    isNonAsciiCssIdentCodePoint(cp)
  );
}

function isCssIdentBodyCodePoint(cp: number, allowColon: boolean): boolean {
  return (
    isCssIdentStartCodePoint(cp) ||
    (cp >= 0x30 && cp <= 0x39) ||
    cp === 0x2d ||
    (allowColon && cp === 0x3a)
  );
}

function consumeCssEscape(input: string, slashIndex: number): number | null {
  if (slashIndex + 1 >= input.length) return null;
  const next = input[slashIndex + 1];
  if (/[\r\n\f]/.test(next)) return null;
  if (/[0-9A-Fa-f]/.test(next)) {
    let i = slashIndex + 2;
    let digits = 1;
    while (i < input.length && digits < 6 && /[0-9A-Fa-f]/.test(input[i])) {
      i++;
      digits++;
    }
    if (i < input.length && /\s/.test(input[i])) {
      i++;
    }
    return i;
  }
  const codePoint = input.codePointAt(slashIndex + 1) ?? 0;
  return slashIndex + 1 + (codePoint > 0xffff ? 2 : 1);
}

function consumeCssIdentifier(
  input: string,
  start: number,
  allowColon = false,
): { nextIndex: number } | null {
  if (start >= input.length) return null;

  let i = start;
  if (input[i] === '\\') {
    const escapedEnd = consumeCssEscape(input, i);
    if (escapedEnd === null) return null;
    i = escapedEnd;
  } else if (input[i] === '-') {
    if (i + 1 >= input.length) return null;
    const next = input[i + 1];
    if (next === '-') {
      i += 2;
    } else if (next === '\\') {
      const escapedEnd = consumeCssEscape(input, i + 1);
      if (escapedEnd === null) return null;
      i = escapedEnd;
    } else {
      const cp = input.codePointAt(i + 1) ?? 0;
      if (!isCssIdentStartCodePoint(cp)) return null;
      i += 1 + (cp > 0xffff ? 2 : 1);
    }
  } else {
    const cp = input.codePointAt(i) ?? 0;
    if (!isCssIdentStartCodePoint(cp)) return null;
    i += cp > 0xffff ? 2 : 1;
  }

  while (i < input.length) {
    if (input[i] === '\\') {
      const escapedEnd = consumeCssEscape(input, i);
      if (escapedEnd === null) return null;
      i = escapedEnd;
    } else {
      const cp = input.codePointAt(i) ?? 0;
      if (!isCssIdentBodyCodePoint(cp, allowColon)) break;
      i += cp > 0xffff ? 2 : 1;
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

function normalizeCssSelectorWhitespace(selector: string): string {
  const trimmed = selector.trim();
  if (!trimmed) return '';
  let result = '';
  let inPendingSpace = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length) {
      if (inPendingSpace) {
        result += ' ';
        inPendingSpace = false;
      }
      result += ch + trimmed[i + 1];
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (inPendingSpace) {
        result += ' ';
        inPendingSpace = false;
      }
      const closeQuote = findClosingCssQuote(trimmed, i);
      if (closeQuote === -1) {
        result += trimmed.slice(i);
        break;
      }
      result += trimmed.slice(i, closeQuote + 1);
      i = closeQuote;
      continue;
    }
    if (/\s/.test(ch)) {
      inPendingSpace = true;
      continue;
    }
    if (inPendingSpace) {
      result += ' ';
      inPendingSpace = false;
    }
    result += ch;
  }
  return result;
}

function normalizeCssSelectorSyntax(
  selector: string,
): CssSelectorValidationResult {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/.test(selector)) {
    return {
      valid: false,
      error: 'CSS selector contains invalid control characters',
    };
  }
  const normalized = normalizeCssSelectorWhitespace(selector);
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
  if (/[\u0000-\u001f\u007f-\u009f]/.test(normalized)) {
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

export type CssSelectorFieldName = 'css_selector' | 'remove_selector';

export type ParsedCssSelectorFields =
  | {
      valid: true;
      cssSelector: string;
      cssSelectorProvided: boolean;
      removeSelector: string;
      removeSelectorProvided: boolean;
    }
  | { valid: false; error: string; field: CssSelectorFieldName };

export function parseCssSelectorFields(
  body: Record<string, unknown>,
  defaults: { cssSelector?: string; removeSelector?: string } = {},
): ParsedCssSelectorFields {
  let cssSelector = defaults.cssSelector ?? '';
  let cssSelectorProvided = false;
  let removeSelector = defaults.removeSelector ?? '';
  let removeSelectorProvided = false;

  for (const field of ['css_selector', 'remove_selector'] as const) {
    const raw = body[field];
    if (raw === undefined) continue;
    if (raw !== null && typeof raw !== 'string') {
      return {
        valid: false,
        error: `${field} must be a string or null`,
        field,
      };
    }
    const validation = validateCssSelector(raw ?? '');
    if (!validation.valid) {
      return {
        valid: false,
        error: validation.error,
        field,
      };
    }
    if (field === 'css_selector') {
      cssSelector = validation.normalized;
      cssSelectorProvided = true;
    } else {
      removeSelector = validation.normalized;
      removeSelectorProvided = true;
    }
  }

  return {
    valid: true,
    cssSelector,
    cssSelectorProvided,
    removeSelector,
    removeSelectorProvided,
  };
}

function normalizeContent(
  html: string,
  baseUrl: string,
  originalUrl?: string,
): string {
  return sanitizeContent(html, baseUrl, originalUrl);
}

function resolveDocumentBaseUrl(
  document: ParsedDocument,
  pageUrl: string,
): string {
  const rawBaseHref =
    document.querySelector('head base[href]')?.getAttribute('href')?.trim() ??
    '';
  if (!rawBaseHref) {
    return pageUrl;
  }

  let resolved: URL;
  try {
    resolved = new URL(rawBaseHref, pageUrl);
  } catch {
    return pageUrl;
  }

  try {
    return validatePublicUrl(resolved).href;
  } catch {
    return pageUrl;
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

const INLINE_HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;

const PRUNED_SELECTOR_DESCENDANTS =
  '[hidden], [aria-hidden="true"], dialog:not([open]), nav, [role="navigation"], button, select, label, form';

function isPrunedSelectorElement(element: Element): boolean {
  if (element.hasAttribute('hidden')) return true;
  if (element.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true') {
    return true;
  }
  const styleAttr = element.getAttribute('style');
  if (styleAttr && INLINE_HIDDEN_STYLE_RE.test(styleAttr)) {
    return true;
  }
  const tag = (element.localName || element.tagName || '').toLowerCase();
  if (
    tag === 'nav' ||
    tag === 'button' ||
    tag === 'select' ||
    tag === 'label' ||
    tag === 'form' ||
    (tag === 'dialog' && !element.hasAttribute('open'))
  ) {
    return true;
  }
  const role = element.getAttribute('role')?.trim().toLowerCase();
  return role === 'navigation';
}

function hasPrunedSelectorAncestor(element: Element): boolean {
  let current = element.parentElement;
  while (current) {
    if (isPrunedSelectorElement(current)) return true;
    current = current.parentElement;
  }
  return false;
}

function serializePrunedSelectorMatch(element: Element): string {
  if (isPrunedSelectorElement(element) || hasPrunedSelectorAncestor(element)) {
    return '';
  }
  const clone = element.cloneNode(true) as Element;
  for (const noisy of Array.from(
    clone.querySelectorAll(PRUNED_SELECTOR_DESCENDANTS),
  )) {
    noisy.remove();
  }
  for (const styled of Array.from(clone.querySelectorAll('[style]'))) {
    const styleAttr = styled.getAttribute('style');
    if (styleAttr && INLINE_HIDDEN_STYLE_RE.test(styleAttr)) {
      styled.remove();
    }
  }
  return clone.outerHTML || clone.innerHTML || '';
}

function plainTextLength(html: string): number {
  return stripTags(html).replace(/\s+/g, ' ').trim().length;
}

const DOM_LAZY_IMG_SRC_ATTRS = [
  'data-src',
  'data-lazy-src',
  'data-original',
  'data-orig-file',
  'data-large-file',
  'data-medium-file',
  'data-actualsrc',
  'data-hi-res-src',
  'data-canonical-src',
  'data-lazy',
  'data-url',
  'data-image',
] as const;

const DOM_LAZY_SRCSET_ATTRS = [
  'srcset',
  'data-srcset',
  'data-lazy-srcset',
  'data-orig-srcset',
] as const;

const DOM_LAZY_CLASS_TOKEN_RE =
  /\b(?:lazy|lazyload|lazyloaded|lazyloading|placeholder|blur-up|lqip|js-only)\b/i;

const DOM_SPACER_SRC_RE =
  /(?:^|[/_.-])(?:1x1|spacer|blank|placeholder|transparent)(?:[._?-]|$)/i;

const preparedMediaDocuments = new WeakSet<object>();

function getElementTag(element: Element): string {
  return (element.localName || element.tagName || '').toLowerCase();
}

function hasDomLazyAttribute(element: Element): boolean {
  for (const attr of DOM_LAZY_IMG_SRC_ATTRS) {
    if (element.getAttribute(attr)?.trim()) return true;
  }
  for (let idx = 1; idx < DOM_LAZY_SRCSET_ATTRS.length; idx++) {
    if (element.getAttribute(DOM_LAZY_SRCSET_ATTRS[idx])?.trim()) return true;
  }
  return Boolean(
    element.getAttribute('data-sizes')?.trim() ||
    element.getAttribute('data-lqip')?.trim() ||
    element.hasAttribute('data-placeholder-background'),
  );
}

function stripLazyClassTokens(element: Element): void {
  const classAttr = element.getAttribute('class');
  if (!classAttr || !/lazy/i.test(classAttr)) return;
  const remaining = classAttr
    .split(/\s+/)
    .filter((token) => token && !/lazy/i.test(token));
  if (remaining.length > 0) {
    element.setAttribute('class', remaining.join(' '));
  } else {
    element.removeAttribute('class');
  }
}

function promoteLazyMediaAttributesInSubtree(
  root: ParentNode & { querySelectorAll: ParsedDocument['querySelectorAll'] },
  document: ParsedDocument,
): void {
  for (const source of Array.from(root.querySelectorAll('source'))) {
    let bestSrcset: string | undefined;
    for (const attr of DOM_LAZY_SRCSET_ATTRS) {
      const raw = source.getAttribute(attr)?.trim();
      if (!raw) continue;
      if (parseSrcsetCandidates(raw).length > 0) {
        bestSrcset = raw;
        break;
      }
    }
    if (!bestSrcset) {
      const dataSrc = source.getAttribute('data-src')?.trim();
      if (dataSrc && serializeSrcsetCandidates(dataSrc)) {
        bestSrcset = dataSrc;
      }
    }
    if (bestSrcset) {
      source.setAttribute('srcset', bestSrcset);
    }
    if (!source.getAttribute('sizes')?.trim()) {
      const dataSizes = source.getAttribute('data-sizes')?.trim();
      if (dataSizes && dataSizes.toLowerCase() !== 'auto') {
        source.setAttribute('sizes', dataSizes);
      }
    }
  }

  for (const img of Array.from(root.querySelectorAll('img'))) {
    const currentSrc = img.getAttribute('src')?.trim() || '';
    const currentSrcUsable =
      isUsableImageSrc(currentSrc) && !DOM_SPACER_SRC_RE.test(currentSrc);
    if (!currentSrcUsable) {
      for (const attr of DOM_LAZY_IMG_SRC_ATTRS) {
        const candidate = img.getAttribute(attr)?.trim();
        if (candidate && isUsableImageSrc(candidate)) {
          img.setAttribute('src', candidate);
          break;
        }
      }
    }

    let bestSrcset: string | undefined;
    for (const attr of DOM_LAZY_SRCSET_ATTRS) {
      const raw = img.getAttribute(attr)?.trim();
      if (!raw) continue;
      if (parseSrcsetCandidates(raw).length > 0) {
        bestSrcset = raw;
        break;
      }
    }
    if (bestSrcset) {
      img.setAttribute('srcset', bestSrcset);
    }

    if (!img.getAttribute('sizes')?.trim()) {
      const dataSizes = img.getAttribute('data-sizes')?.trim();
      if (dataSizes && dataSizes.toLowerCase() !== 'auto') {
        img.setAttribute('sizes', dataSizes);
      }
    }

    if (!isUsableImageSrc(img.getAttribute('src') || undefined)) {
      const ownSrcset = img.getAttribute('srcset');
      const ownFallback = ownSrcset
        ? parseSrcsetCandidates(ownSrcset)[0]?.url
        : undefined;
      if (ownFallback) {
        img.setAttribute('src', ownFallback);
      } else if (
        img.parentElement &&
        getElementTag(img.parentElement) === 'picture'
      ) {
        for (const source of Array.from(
          img.parentElement.querySelectorAll('source'),
        )) {
          const sourceSrcset = source.getAttribute('srcset');
          const sourceFallback = sourceSrcset
            ? parseSrcsetCandidates(sourceSrcset)[0]?.url
            : undefined;
          if (sourceFallback) {
            img.setAttribute('src', sourceFallback);
            break;
          }
        }
      }
    }

    if (
      isUsableImageSrc(img.getAttribute('src') || undefined) ||
      Boolean(img.getAttribute('srcset')?.trim())
    ) {
      stripLazyClassTokens(img);
    }
  }

  for (const figure of Array.from(root.querySelectorAll('figure'))) {
    const hasUsableImg = Array.from(figure.querySelectorAll('img')).some(
      (img) =>
        isUsableImageSrc(img.getAttribute('src') || undefined) ||
        Boolean(
          img.getAttribute('srcset') &&
          parseSrcsetCandidates(img.getAttribute('srcset')!).length > 0,
        ),
    );
    if (hasUsableImg) continue;

    const candidates: Element[] = [
      figure,
      ...Array.from(
        figure.querySelectorAll(
          '[data-src], [data-lazy-src], [data-original], [data-orig-file], [data-large-file], [data-url], [data-image]',
        ),
      ),
    ];
    let promotedSrc: string | undefined;
    let promotedAlt = '';
    for (const candidateEl of candidates) {
      for (const attr of DOM_LAZY_IMG_SRC_ATTRS) {
        const val = candidateEl.getAttribute(attr)?.trim();
        if (val && isUsableImageSrc(val)) {
          promotedSrc = val;
          promotedAlt =
            candidateEl.getAttribute('data-alt')?.trim() ||
            candidateEl.getAttribute('alt')?.trim() ||
            '';
          break;
        }
      }
      if (promotedSrc) break;
    }

    if (promotedSrc) {
      const img = document.createElement('img');
      img.setAttribute('src', promotedSrc);
      if (promotedAlt) {
        img.setAttribute('alt', promotedAlt);
      }
      const figcaption = figure.querySelector('figcaption');
      if (figcaption && figcaption.parentNode === figure) {
        figure.insertBefore(img, figcaption);
      } else {
        figure.insertBefore(img, figure.firstChild);
      }
    }
  }
}

function hasUsableMediaInElement(element: Element): boolean {
  const tag = getElementTag(element);
  if (tag === 'img') {
    const src = element.getAttribute('src')?.trim();
    const srcset = element.getAttribute('srcset')?.trim();
    return (
      isUsableImageSrc(src) ||
      Boolean(srcset && parseSrcsetCandidates(srcset).length > 0)
    );
  }
  if (tag === 'source') {
    const srcset = element.getAttribute('srcset')?.trim();
    return Boolean(srcset && parseSrcsetCandidates(srcset).length > 0);
  }
  for (const img of Array.from(element.querySelectorAll('img'))) {
    if (hasUsableMediaInElement(img)) return true;
  }
  for (const source of Array.from(element.querySelectorAll('source'))) {
    if (hasUsableMediaInElement(source)) return true;
  }
  return false;
}

function collectNoscriptMediaElements(
  container: Element,
  insideFigure: boolean,
): Element[] {
  const results: Element[] = [];
  const visit = (parent: Element): void => {
    for (const child of Array.from(parent.children)) {
      const tag = getElementTag(child);
      if (tag === 'figure') {
        if (!hasUsableMediaInElement(child)) continue;
        if (insideFigure) {
          for (const figChild of Array.from(child.children)) {
            const figChildTag = getElementTag(figChild);
            if (
              figChildTag === 'figcaption' ||
              hasUsableMediaInElement(figChild)
            ) {
              results.push(figChild);
            }
          }
        } else {
          // Drop stray non-media direct text nodes outside <figcaption> inside <figure>
          for (const node of Array.from(child.childNodes)) {
            if (node.nodeType === 3 && node.textContent?.trim()) {
              node.textContent = '';
            }
          }
          results.push(child);
        }
      } else if (tag === 'picture' || tag === 'img') {
        if (hasUsableMediaInElement(child)) {
          results.push(child);
        }
      } else if (tag === 'a') {
        if (hasUsableMediaInElement(child)) {
          for (const node of Array.from(child.childNodes)) {
            if (node.nodeType === 3 && node.textContent?.trim()) {
              node.textContent = '';
            }
          }
          results.push(child);
        }
      } else if (tag === 'figcaption' && insideFigure) {
        results.push(child);
      } else {
        visit(child);
      }
    }
  };
  visit(container);
  return results;
}

function isPlaceholderMediaSibling(
  element: Element | null,
  noscriptImgSrcs: Set<string>,
): boolean {
  if (!element) return false;
  const tag = getElementTag(element);
  if (tag === 'img') {
    if (
      element.hasAttribute('hidden') ||
      element.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true' ||
      INLINE_HIDDEN_STYLE_RE.test(element.getAttribute('style') || '')
    ) {
      return true;
    }
    let promotedLazySrc: string | undefined;
    for (const attr of DOM_LAZY_IMG_SRC_ATTRS) {
      const candidate = element.getAttribute(attr)?.trim();
      if (candidate && isUsableImageSrc(candidate)) {
        promotedLazySrc = candidate;
        break;
      }
    }
    if (!promotedLazySrc) {
      for (let idx = 1; idx < DOM_LAZY_SRCSET_ATTRS.length; idx++) {
        const rawSet = element.getAttribute(DOM_LAZY_SRCSET_ATTRS[idx])?.trim();
        if (rawSet) {
          promotedLazySrc = parseSrcsetCandidates(rawSet)[0]?.url;
          if (promotedLazySrc) break;
        }
      }
    }
    if (promotedLazySrc) {
      return noscriptImgSrcs.has(promotedLazySrc);
    }
    const src = element.getAttribute('src')?.trim() || '';
    if (!src || !isUsableImageSrc(src) || DOM_SPACER_SRC_RE.test(src)) {
      return true;
    }
    if (DOM_LAZY_CLASS_TOKEN_RE.test(element.getAttribute('class') || '')) {
      return true;
    }
    return noscriptImgSrcs.has(src);
  }
  if (tag === 'picture') {
    if ((element.textContent || '').trim()) return false;
    const imgs = Array.from(element.querySelectorAll('img'));
    const sources = Array.from(element.querySelectorAll('source'));
    if (imgs.length === 0 && sources.length === 0) return true;
    const allImgsReplaceable = imgs.every((img) =>
      isPlaceholderMediaSibling(img, noscriptImgSrcs),
    );
    const hasStaticSource = sources.some((source) => {
      const srcset = source.getAttribute('srcset')?.trim();
      return (
        Boolean(srcset && parseSrcsetCandidates(srcset).length > 0) &&
        !hasDomLazyAttribute(source) &&
        !DOM_LAZY_CLASS_TOKEN_RE.test(source.getAttribute('class') || '')
      );
    });
    return allImgsReplaceable && !hasStaticSource;
  }
  return false;
}

function hasFigureAncestor(element: Element): boolean {
  let current = element.parentElement;
  while (current) {
    if (getElementTag(current) === 'figure') return true;
    current = current.parentElement;
  }
  return false;
}

function prepareDocumentMediaForExtraction(document: ParsedDocument): void {
  if (preparedMediaDocuments.has(document)) return;
  preparedMediaDocuments.add(document);

  for (const noscript of Array.from(document.querySelectorAll('noscript'))) {
    const parent = noscript.parentNode;
    if (!parent) continue;

    const rawHtml = (noscript.innerHTML || noscript.textContent || '').trim();
    const candidateHtml =
      !rawHtml.includes('<') && rawHtml.includes('&')
        ? decodeHtmlEntities(rawHtml)
        : rawHtml;

    if (!/<(?:img|picture|source|figure)\b/i.test(candidateHtml)) {
      noscript.remove();
      continue;
    }

    const container = document.createElement('div');
    container.innerHTML = candidateHtml;
    for (const unsafe of Array.from(
      container.querySelectorAll(
        'script, style, iframe, object, embed, form, button, select, label, textarea, template, noscript, svg, math',
      ),
    )) {
      unsafe.remove();
    }

    promoteLazyMediaAttributesInSubtree(container, document);
    const insideFigure = hasFigureAncestor(noscript);
    const mediaElements = collectNoscriptMediaElements(container, insideFigure);
    if (mediaElements.length === 0) {
      noscript.remove();
      continue;
    }

    const noscriptImgSrcs = new Set<string>();
    for (const mediaEl of mediaElements) {
      if (getElementTag(mediaEl) === 'img') {
        const src = mediaEl.getAttribute('src')?.trim();
        if (src) noscriptImgSrcs.add(src);
      }
      for (const img of Array.from(mediaEl.querySelectorAll('img'))) {
        const src = img.getAttribute('src')?.trim();
        if (src) noscriptImgSrcs.add(src);
      }
    }

    const prevSibling = noscript.previousElementSibling;
    if (isPlaceholderMediaSibling(prevSibling, noscriptImgSrcs)) {
      prevSibling!.remove();
    }
    const nextSibling = noscript.nextElementSibling;
    if (isPlaceholderMediaSibling(nextSibling, noscriptImgSrcs)) {
      nextSibling!.remove();
    }

    for (const mediaEl of mediaElements) {
      parent.insertBefore(mediaEl, noscript);
    }
    noscript.remove();
  }

  promoteLazyMediaAttributesInSubtree(document, document);
}

function evaluateCssSelectorOnDocument(
  document: ParsedDocument,
  pageUrl: string,
  normalizedCss: string,
  originalUrl?: string,
): { selectorMatches: number; content: string | null } | null {
  try {
    const matches = Array.from(document.querySelectorAll(normalizedCss));
    if (matches.length === 0) {
      return { selectorMatches: 0, content: null };
    }

    const topLevelMatches = filterTopLevelMatches(matches);
    const matchCount = topLevelMatches.length;
    const prunedFragments = topLevelMatches
      .map((element) => serializePrunedSelectorMatch(element))
      .filter(Boolean);
    if (prunedFragments.length === 0) {
      return { selectorMatches: matchCount, content: null };
    }

    const combinedHtml = prunedFragments.join('\n');
    if (!combinedHtml.trim()) {
      return { selectorMatches: matchCount, content: null };
    }

    const content = normalizeContent(combinedHtml, pageUrl, originalUrl);
    if (
      !content.trim() ||
      plainTextLength(content) < MIN_CSS_SELECTOR_TEXT_LENGTH ||
      isGarbageContent(content)
    ) {
      return { selectorMatches: matchCount, content: null };
    }

    return {
      selectorMatches: matchCount,
      content,
    };
  } catch {
    return null;
  }
}

function extractFromDocumentWithCssSelector(
  document: ParsedDocument,
  pageUrl: string,
  cssSelector: string,
  resolveTitle: () => string,
  originalUrl?: string,
): { title: string; content: string; selectorMatched: true } | null {
  const validation = normalizeCssSelectorSyntax(cssSelector);
  if (!validation.valid || !validation.normalized) {
    return null;
  }

  prepareDocumentMediaForExtraction(document);
  const evaluated = evaluateCssSelectorOnDocument(
    document,
    pageUrl,
    validation.normalized,
    originalUrl,
  );
  if (!evaluated || !evaluated.content) {
    return null;
  }

  return {
    title: resolveTitle(),
    content: evaluated.content,
    selectorMatched: true,
  };
}

function stripRemovedElements(
  document: ParsedDocument,
  removeSelector?: string | null,
): number {
  if (!removeSelector || !removeSelector.trim()) return 0;
  const validation = validateCssSelector(removeSelector);
  if (!validation.valid || !validation.normalized) return 0;

  try {
    const matches = Array.from(
      document.querySelectorAll(validation.normalized),
    );
    const topLevel = filterTopLevelMatches(matches);
    for (const element of topLevel) {
      if (typeof element.remove === 'function') {
        element.remove();
      } else {
        element.parentNode?.removeChild(element);
      }
    }
    return topLevel.length;
  } catch {
    return 0;
  }
}

export function extractWithCssSelector(
  html: string,
  pageUrl: string,
  cssSelector: string,
  removeSelector?: string | null,
): { title: string; content: string; selectorMatched: true } | null {
  const validation = normalizeCssSelectorSyntax(cssSelector);
  if (!validation.valid || !validation.normalized) {
    return null;
  }

  try {
    const domHtml = stripDoctypeDeclarations(html);
    if (!domHtml.trim()) {
      return null;
    }
    const { document } = parseHTML(domHtml);
    const effectiveBaseUrl = resolveDocumentBaseUrl(document, pageUrl);
    const originalUrl = effectiveBaseUrl !== pageUrl ? pageUrl : undefined;
    stripRemovedElements(document, removeSelector);
    prepareDocumentMediaForExtraction(document);
    return extractFromDocumentWithCssSelector(
      document,
      effectiveBaseUrl,
      validation.normalized,
      () => extractTitleFromHtml(domHtml, ''),
      originalUrl,
    );
  } catch {
    return null;
  }
}

function extractFromDocumentWithReadability(
  document: ParsedDocument,
  pageUrl: string,
  originalUrl?: string,
): {
  title: string;
  content: string;
  author?: string;
  summary?: string;
} | null {
  try {
    prepareDocumentMediaForExtraction(document);
    for (const baseElement of Array.from(document.querySelectorAll('base'))) {
      if (typeof baseElement.remove === 'function') {
        baseElement.remove();
      } else {
        baseElement.parentNode?.removeChild(baseElement);
      }
    }
    const reader = new Readability(document);
    const article = reader.parse();
    if (!article || !article.content) return null;
    const author =
      typeof article.byline === 'string' && article.byline.trim()
        ? article.byline.trim()
        : undefined;
    const summary =
      typeof article.excerpt === 'string' && article.excerpt.trim()
        ? article.excerpt.trim()
        : undefined;
    return {
      title: article.title || '',
      content: normalizeContent(article.content, pageUrl, originalUrl),
      ...(author ? { author } : {}),
      ...(summary ? { summary } : {}),
    };
  } catch {
    return null;
  }
}

export type SelectorPreviewResult = {
  title: string;
  content: string;
  plainTextLength: number;
  selectorMatches: number;
  removedMatches: number;
  matchCounts: {
    selector: number;
    removed: number;
  };
  mode: 'selector' | 'readability';
  usedFallback: boolean;
  finalUrl: string;
};

export function previewHtmlWithSelectors(
  html: string,
  pageUrl: string,
  options: {
    cssSelector?: string | null;
    removeSelector?: string | null;
  } = {},
): Omit<SelectorPreviewResult, 'finalUrl'> | null {
  if (isCloudflareChallenge(html)) return null;

  const trimmedCss = options.cssSelector?.trim() || '';
  const trimmedRemove = options.removeSelector?.trim() || '';

  let normalizedCss = '';
  if (trimmedCss) {
    const cssValidation = validateCssSelector(trimmedCss);
    if (!cssValidation.valid) return null;
    normalizedCss = cssValidation.normalized;
  }

  const domHtml = stripDoctypeDeclarations(html);
  if (!domHtml.trim()) return null;

  let document: ParsedDocument;
  try {
    ({ document } = parseHTML(domHtml));
  } catch {
    return null;
  }

  const effectiveBaseUrl = resolveDocumentBaseUrl(document, pageUrl);
  const originalUrl = effectiveBaseUrl !== pageUrl ? pageUrl : undefined;
  const cleanedHtml = stripHtmlComments(domHtml);
  const lowerHtml = toAsciiLowerCase(cleanedHtml);
  const removedMatches = stripRemovedElements(document, trimmedRemove);
  prepareDocumentMediaForExtraction(document);
  let selectorMatches = 0;
  let selectorContent: string | null = null;

  if (normalizedCss) {
    const evaluated = evaluateCssSelectorOnDocument(
      document,
      effectiveBaseUrl,
      normalizedCss,
      originalUrl,
    );
    if (!evaluated) {
      return null;
    }
    selectorMatches = evaluated.selectorMatches;
    selectorContent = evaluated.content;
  }

  if (selectorContent !== null) {
    return {
      title: extractTitleFromLower(cleanedHtml, lowerHtml, ''),
      content: selectorContent,
      plainTextLength: stripHtml(selectorContent).length,
      selectorMatches,
      removedMatches,
      matchCounts: {
        selector: selectorMatches,
        removed: removedMatches,
      },
      mode: 'selector',
      usedFallback: false,
    };
  }

  const readability = extractFromDocumentWithReadability(
    document,
    effectiveBaseUrl,
    originalUrl,
  );
  if (
    !readability ||
    !readability.content.trim() ||
    isGarbageContent(readability.content)
  ) {
    return null;
  }

  return {
    title:
      readability.title || extractTitleFromLower(cleanedHtml, lowerHtml, ''),
    content: readability.content,
    plainTextLength: stripHtml(readability.content).length,
    selectorMatches,
    removedMatches,
    matchCounts: {
      selector: selectorMatches,
      removed: removedMatches,
    },
    mode: 'readability',
    usedFallback: Boolean(normalizedCss),
  };
}

export async function previewPublisherArticle(
  url: string,
  options: {
    proxyBaseUrl?: string;
    cssSelector?: string | null;
    removeSelector?: string | null;
    feedOrigin?: string;
    authorization?: string;
    cookie?: string;
    userAgent?: string;
    customHeaders?: Record<string, string>;
  } = {},
): Promise<SelectorPreviewResult | null> {
  const { effectiveProxyBaseUrl, headerOptions } = resolvePublisherRequestAuth(
    url,
    options.proxyBaseUrl,
    options,
  );
  const page = await fetchPage(
    url,
    12000,
    effectiveProxyBaseUrl,
    undefined,
    headerOptions,
  );
  if (!page.ok || page.challengeDetected || isCloudflareChallenge(page.html)) {
    return null;
  }
  const preview = previewHtmlWithSelectors(page.html, page.url, {
    cssSelector: options.cssSelector,
    removeSelector: options.removeSelector,
  });
  if (!preview) return null;
  return {
    ...preview,
    finalUrl: page.url,
  };
}

export async function fetchPublisherArticle(
  url: string,
  proxyBaseUrl?: string,
  cssSelector?: string | null,
  removeSelectorOrOptions?: string | null | PublisherArticleRequestOptions,
): Promise<PublisherArticleResult | null> {
  const normalizedOptions: PublisherArticleRequestOptions | undefined =
    typeof removeSelectorOrOptions === 'string'
      ? { removeSelector: removeSelectorOrOptions }
      : removeSelectorOrOptions && typeof removeSelectorOrOptions === 'object'
        ? removeSelectorOrOptions
        : undefined;
  const removeSelector = normalizedOptions?.removeSelector ?? null;
  const { effectiveProxyBaseUrl, headerOptions } = resolvePublisherRequestAuth(
    url,
    proxyBaseUrl,
    normalizedOptions,
  );
  const page = await fetchPage(
    url,
    12000,
    effectiveProxyBaseUrl,
    undefined,
    headerOptions,
  );
  if (!page.ok) {
    recordPublisherFailure({
      error: page.error,
      retryable: page.retryable,
      permanent: !page.retryable,
      ...(page.reason ? { reason: page.reason } : {}),
      ...(page.httpStatus !== undefined
        ? {
            reason: page.reason ?? ('http_error' as const),
            httpStatus: page.httpStatus,
          }
        : {}),
      ...(page.retryAt !== undefined ? { retryAt: page.retryAt } : {}),
      ...(page.ssrfBlocked
        ? { reason: 'blocked_fetch' as const, ssrfBlocked: true }
        : {}),
      cause: page.cause,
    });
    if (page.retryable) {
      return {
        title: '',
        content: '',
        retryable: true,
        error: page.error,
        ...(page.httpStatus !== undefined
          ? { httpStatus: page.httpStatus }
          : {}),
        ...(page.retryAt !== undefined ? { retryAt: page.retryAt } : {}),
      };
    }
    return null;
  }
  if (page.challengeDetected || isCloudflareChallenge(page.html)) {
    recordPublisherFailure({
      error: 'Publisher returned a bot challenge page',
      retryable: false,
      permanent: true,
      reason: 'challenge',
    });
    return null;
  }

  const domHtml = stripDoctypeDeclarations(page.html);
  if (!domHtml.trim()) {
    recordPublisherFailure({
      error: 'Failed to extract full text from publisher',
      retryable: false,
      permanent: true,
      reason: 'empty_extraction',
    });
    return null;
  }

  let document: ParsedDocument;
  try {
    ({ document } = parseHTML(domHtml));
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

  const effectiveBaseUrl = resolveDocumentBaseUrl(document, page.url);
  const originalUrl = effectiveBaseUrl !== page.url ? page.url : undefined;
  const removedMatches = stripRemovedElements(document, removeSelector);
  prepareDocumentMediaForExtraction(document);
  const cleanedHtml = stripHtmlComments(domHtml);
  const lowerHtml = toAsciiLowerCase(cleanedHtml);
  const imageUrl = extractImageFromLower(
    cleanedHtml,
    lowerHtml,
    effectiveBaseUrl,
  );
  const trimmedSelector = cssSelector?.trim() || '';
  const selectorParsed = trimmedSelector
    ? extractFromDocumentWithCssSelector(
        document,
        effectiveBaseUrl,
        trimmedSelector,
        () => extractTitleFromLower(cleanedHtml, lowerHtml, ''),
        originalUrl,
      )
    : null;
  if (selectorParsed) {
    return {
      ...selectorParsed,
      finalUrl: page.url,
      imageUrl,
      selectorMatched: true,
      ...(removedMatches > 0 ? { removedSelectorMatched: true } : {}),
    };
  }

  const readabilityParsed = extractFromDocumentWithReadability(
    document,
    effectiveBaseUrl,
    originalUrl,
  );
  if (!readabilityParsed || !readabilityParsed.content.trim()) {
    recordPublisherFailure({
      error: 'Failed to extract full text from publisher',
      retryable: false,
      permanent: true,
      reason: 'empty_extraction',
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

  return {
    ...readabilityParsed,
    finalUrl: page.url,
    imageUrl,
    selectorMatched: false,
    ...(removedMatches > 0 ? { removedSelectorMatched: true } : {}),
  };
}

export async function fetchPublisherArticleDetailed(
  url: string,
  proxyBaseUrl?: string,
  cssSelector?: string | null,
  options: { now?: number | (() => number) } = {},
) {
  const { value, failure } = await withPublisherFetchDiagnostics(
    () => fetchPublisherArticle(url, proxyBaseUrl, cssSelector),
    options,
  );
  const article = value && value.content?.trim() ? value : null;
  return { article, failure };
}

function extractWithFallbackFromLower(
  cleanedHtml: string,
  lowerHtml: string,
  pageUrl: string,
  fallbackTitle: string,
  imageUrl: string | undefined,
  originalUrl?: string,
  cachedTitle?: string,
): { title: string; content: string; imageUrl?: string } | null {
  const extractedHtml = extractCandidateHtmlFromLower(cleanedHtml, lowerHtml);
  const content = normalizeContent(extractedHtml, pageUrl, originalUrl);
  if (!content.trim()) return null;
  const title =
    cachedTitle ?? extractTitleFromLower(cleanedHtml, lowerHtml, fallbackTitle);
  return { title, content, imageUrl };
}

export function isGarbageContent(content: string): boolean {
  const withoutComments = stripHtmlComments(content);
  const visibleHtml = stripHiddenHtmlElements(
    withoutComments,
    toAsciiLowerCase(withoutComments),
  );
  const text = decodeHtmlEntities(stripTags(visibleHtml))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!text) return true;
  if (text.length >= MAX_GARBAGE_TEXT_LENGTH) return false;
  if (hasShortChallengeProse(text)) return true;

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
      text.startsWith(indicator + ' ') ||
      text.includes(indicator)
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
  cssSelector?: string | null,
  removeSelector?: string | null,
  options: { respectBaseHref?: boolean } = {},
): ArchivedArticle | null {
  if (isCloudflareChallenge(html)) return null;
  const respectBaseHref = options.respectBaseHref !== false;
  const domHtml = stripDoctypeDeclarations(html);
  const cleanedHtml = stripHtmlComments(domHtml);
  const lowerHtml = toAsciiLowerCase(cleanedHtml);
  const readabilityFallbackTitle = useHtmlTitleFallback
    ? extractTitleFromLower(cleanedHtml, lowerHtml, fallbackTitle)
    : fallbackTitle;

  let document: ParsedDocument | null;
  try {
    ({ document } = domHtml.trim() ? parseHTML(domHtml) : { document: null });
  } catch {
    document = null;
  }

  const effectiveBaseUrl =
    respectBaseHref && document
      ? resolveDocumentBaseUrl(document, pageUrl)
      : pageUrl;
  const effectiveOriginalUrl =
    originalUrl ?? (effectiveBaseUrl !== pageUrl ? pageUrl : undefined);
  const imageUrl = extractImageFromLower(
    cleanedHtml,
    lowerHtml,
    effectiveBaseUrl,
  );

  let removedCount = 0;
  if (document) {
    removedCount = stripRemovedElements(document, removeSelector);
    prepareDocumentMediaForExtraction(document);
  }

  const trimmedSelector = cssSelector?.trim() || '';
  if (document && trimmedSelector) {
    const selectorParsed = extractFromDocumentWithCssSelector(
      document,
      effectiveBaseUrl,
      trimmedSelector,
      () => extractTitleFromLower(cleanedHtml, lowerHtml, ''),
      effectiveOriginalUrl,
    );
    if (selectorParsed?.content && !isGarbageContent(selectorParsed.content)) {
      return {
        archiveUrl: pageUrl,
        title: selectorParsed.title || readabilityFallbackTitle,
        content: selectorParsed.content,
        imageUrl,
      };
    }
  }

  // Try Readability for clean extraction (including when cssSelector misses mirror markup)
  const readability = document
    ? extractFromDocumentWithReadability(
        document,
        effectiveBaseUrl,
        effectiveOriginalUrl,
      )
    : null;
  if (readability?.content && !isGarbageContent(readability.content)) {
    return {
      archiveUrl: pageUrl,
      title: readability.title || readabilityFallbackTitle,
      content: readability.content,
      imageUrl,
    };
  }

  // Fallback to single-pass scan extraction reusing cleanedHtml and lowerHtml
  const fallbackSourceHtml =
    removedCount > 0 && document
      ? stripHtmlComments(
          document.documentElement?.outerHTML ||
            document.body?.outerHTML ||
            cleanedHtml,
        )
      : cleanedHtml;
  const fallbackLowerHtml =
    fallbackSourceHtml === cleanedHtml
      ? lowerHtml
      : toAsciiLowerCase(fallbackSourceHtml);
  const fallback = extractWithFallbackFromLower(
    fallbackSourceHtml,
    fallbackLowerHtml,
    effectiveBaseUrl,
    fallbackTitle,
    imageUrl,
    effectiveOriginalUrl,
    useHtmlTitleFallback ? readabilityFallbackTitle : fallbackTitle,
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
  proxyBaseUrl?: string,
  cssSelector?: string | null,
  removeSelector?: string | null,
): Promise<ArchivedArticle | null> {
  const searchUrl = `${mirror}/${originalUrl}`;
  const searchPage = await fetchPage(
    searchUrl,
    MIRROR_REQUEST_TIMEOUT_MS,
    proxyBaseUrl,
    deadline,
  );
  if (!searchPage.ok || callbacks.cancelSignal.aborted) {
    if (!searchPage.ok && searchPage.challengeDetected) {
      callbacks.onChallenge();
    }
    return null;
  }

  if (searchPage.challengeDetected) {
    callbacks.onChallenge();
    return null;
  }

  // If it's a direct snapshot page, extract content immediately
  if (isArchiveSnapshotPage(searchPage.html)) {
    const result = extractFromSnapshotPage(
      searchPage.html,
      searchPage.url,
      fallbackTitle,
      originalUrl,
      true,
      cssSelector,
      removeSelector,
      { respectBaseHref: false },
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
          proxyBaseUrl,
          snapshotDeadline,
        );
        if (
          !snapshotPage.ok ||
          snapshotController.signal.aborted ||
          callbacks.cancelSignal.aborted
        ) {
          if (!snapshotPage.ok && snapshotPage.challengeDetected) {
            if (!reportedChallenge) {
              reportedChallenge = true;
              callbacks.onChallenge();
            }
            snapshotController.abort();
            return;
          }
          continue;
        }

        if (snapshotPage.challengeDetected) {
          if (!reportedChallenge) {
            reportedChallenge = true;
            callbacks.onChallenge();
          }
          snapshotController.abort();
          return;
        }

        if (isArchiveSnapshotPage(snapshotPage.html)) {
          const result = extractFromSnapshotPage(
            snapshotPage.html,
            snapshotPage.url,
            fallbackTitle,
            originalUrl,
            true,
            cssSelector,
            removeSelector,
            { respectBaseHref: false },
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
  proxyBaseUrl?: string,
  cssSelector?: string | null,
  removeSelector?: string | null,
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
        proxyBaseUrl,
        cssSelector,
        removeSelector,
      );
    }
  });

  await Promise.all(workers);
  return winningArticle;
}

async function tryJinaAi(
  originalUrl: string,
  fallbackTitle: string,
  proxyBaseUrl?: string,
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
        proxyBaseUrl,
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
  cssSelector?: string | null,
  removeSelectorOrOptions?: string | null | PublisherArticleRequestOptions,
): Promise<ArchivedArticle | null> {
  try {
    // Validate before sending the URL to an archive mirror or extraction
    // service, and again before fetching the original after redirects.
    await assertPublicNetworkUrl(originalUrl);
  } catch {
    return null;
  }

  const normalizedOptions: PublisherArticleRequestOptions | undefined =
    typeof removeSelectorOrOptions === 'string'
      ? { removeSelector: removeSelectorOrOptions }
      : removeSelectorOrOptions && typeof removeSelectorOrOptions === 'object'
        ? removeSelectorOrOptions
        : undefined;
  const removeSelector = normalizedOptions?.removeSelector ?? null;

  // 1. Probe archive mirrors concurrently with a bounded mirror deadline.
  // Never send publisher Authorization or Cookie headers to archive mirrors.
  const mirrorResult = await probeArchiveMirrors(
    originalUrl,
    fallbackTitle,
    proxyBaseUrl,
    cssSelector,
    removeSelector,
  );
  if (mirrorResult) {
    return mirrorResult;
  }

  // 2. Fallback: jina.ai content extraction (often bypasses paywalls).
  // Never send publisher Authorization or Cookie headers to r.jina.ai.
  const jinaResult = await tryJinaAi(originalUrl, fallbackTitle, proxyBaseUrl);
  if (jinaResult) {
    return jinaResult;
  }

  // 3. Last resort: fetch original directly with origin-scoped auth, CSS selector, or Readability.
  const { effectiveProxyBaseUrl, headerOptions } = resolvePublisherRequestAuth(
    originalUrl,
    proxyBaseUrl,
    normalizedOptions,
  );
  const originalPage = await fetchPage(
    originalUrl,
    8_000,
    effectiveProxyBaseUrl,
    undefined,
    headerOptions,
  );
  if (originalPage.ok) {
    return extractFromSnapshotPage(
      originalPage.html,
      originalPage.url,
      fallbackTitle,
      originalUrl,
      false,
      cssSelector,
      removeSelector,
    );
  }

  return null;
}
