import { DOMParser } from 'linkedom';
import {
  BROWSER_USER_AGENT,
  fetchSafe,
  readResponseText,
  validatePublicUrl,
} from '#lib/server/network.ts';

export const FAVICON_DISCOVERY_TIMEOUT_MS = 5_000;
export const MAX_FAVICON_HTML_BYTES = 512 * 1024;
export const MAX_FAVICON_PROBE_BYTES = 512 * 1024;
export const FAVICON_RETRY_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

const FAVICON_HTML_CONTENT_TYPES = [
  'text/html',
  'application/xhtml+xml',
] as const;

const ICON_IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i;

export interface DiscoverWebsiteIconOptions {
  siteUrl?: string | null;
  feedUrl?: string | null;
  proxyBaseUrl?: string;
  userAgent?: string;
  deadline?: AbortSignal;
  timeoutMs?: number;
}

function safeHttpUrl(value: unknown, baseUrl?: string): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = baseUrl
      ? new URL(value.trim(), baseUrl)
      : new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function parseIconSizeScore(sizesAttr: string | undefined): number {
  if (!sizesAttr) return 0;
  const trimmed = sizesAttr.trim().toLowerCase();
  if (!trimmed) return 0;
  if (trimmed === 'any') return 192;
  let best = 0;
  for (const token of trimmed.split(/\s+/)) {
    const match = /^(\d+)x(\d+)$/.exec(token);
    if (!match) continue;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height)) continue;
    const dim = Math.min(width, height);
    if (dim > 0) {
      best = Math.max(best, Math.min(dim, 192));
    }
  }
  return best;
}

function getIconCandidatePriority(
  relTokens: readonly string[],
  typeAttr: string | undefined,
  sizesAttr: string | undefined,
  resolvedUrl: string,
): { tier: number; sizeScore: number } | null {
  const isStandardIcon = relTokens.includes('icon');
  const isAppleTouchIcon =
    relTokens.includes('apple-touch-icon') ||
    relTokens.includes('apple-touch-icon-precomposed');

  if (!isStandardIcon && !isAppleTouchIcon) {
    return null;
  }

  const normalizedType = (typeAttr || '').toLowerCase().split(';')[0].trim();
  const normalizedSizes = (sizesAttr || '').trim().toLowerCase();
  let pathname = '';
  try {
    pathname = new URL(resolvedUrl).pathname.toLowerCase();
  } catch {
    // Keep empty pathname on URL parse failure
  }

  const sizeScore = parseIconSizeScore(sizesAttr);

  if (isStandardIcon) {
    const isRichIcon =
      normalizedType === 'image/svg+xml' ||
      normalizedType === 'image/png' ||
      normalizedType === 'image/webp' ||
      normalizedSizes === 'any' ||
      pathname.endsWith('.svg') ||
      pathname.endsWith('.png') ||
      pathname.endsWith('.webp');
    return { tier: isRichIcon ? 3 : 2, sizeScore };
  }

  return { tier: 1, sizeScore };
}

/**
 * Extracts and ranks the best public HTTP(S) website icon URL from a parsed
 * HTML document (`rel="icon"`, `rel="shortcut icon"`, `rel="apple-touch-icon"`).
 */
export function extractHtmlIconUrl(
  document: Document,
  finalUrl: string,
): string | undefined {
  const base =
    safeHttpUrl(
      document.querySelector('head base[href]')?.getAttribute('href'),
      finalUrl,
    ) || finalUrl;

  let bestCandidate:
    { url: string; tier: number; sizeScore: number } | undefined;

  for (const link of document.querySelectorAll('link')) {
    const attrs = Object.fromEntries(
      Array.from(link.attributes, ({ name, value }) => [
        name.toLowerCase(),
        value,
      ]),
    );
    const relTokens = (attrs.rel || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (relTokens.length === 0) continue;

    const rawHref = attrs.href?.trim() || '';
    if (!rawHref) continue;

    const resolved = safeHttpUrl(rawHref, base);
    if (!resolved) continue;

    const priority = getIconCandidatePriority(
      relTokens,
      attrs.type,
      attrs.sizes,
      resolved,
    );
    if (!priority) continue;

    try {
      validatePublicUrl(resolved);
    } catch {
      continue;
    }

    if (
      !bestCandidate ||
      priority.tier > bestCandidate.tier ||
      (priority.tier === bestCandidate.tier &&
        priority.sizeScore > bestCandidate.sizeScore)
    ) {
      bestCandidate = {
        url: resolved,
        tier: priority.tier,
        sizeScore: priority.sizeScore,
      };
    }
  }

  return bestCandidate?.url;
}

function resolveHomepageTarget(
  siteUrl: string | null | undefined,
  feedUrl: string | null | undefined,
): string | undefined {
  const safeSite = safeHttpUrl(siteUrl);
  if (safeSite) {
    try {
      validatePublicUrl(safeSite);
      return safeSite;
    } catch {
      // Fall through to feed origin
    }
  }

  const safeFeed = safeHttpUrl(feedUrl);
  if (safeFeed) {
    try {
      const originUrl = new URL('/', safeFeed).href;
      validatePublicUrl(originUrl);
      return originUrl;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/**
 * Bounded, SSRF-safe homepage favicon discovery fallback.
 * Performs at most one homepage HTML fetch and at most one `/favicon.ico` probe.
 * Never forwards feed authentication headers (`Authorization` or `Cookie`) and
 * always fails open (`undefined`) on errors or timeouts.
 */
export async function discoverWebsiteIconUrl(
  options: DiscoverWebsiteIconOptions,
): Promise<string | undefined> {
  const homepageUrl = resolveHomepageTarget(options.siteUrl, options.feedUrl);
  if (!homepageUrl) return undefined;

  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : FAVICON_DISCOVERY_TIMEOUT_MS;

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.deadline
    ? AbortSignal.any([options.deadline, timeoutSignal])
    : timeoutSignal;

  if (signal.aborted) return undefined;

  const userAgent = options.userAgent?.trim() || BROWSER_USER_AGENT;
  let probeOrigin = new URL(homepageUrl).origin;

  // Step 1: Fetch homepage HTML (at most 1 request) and scan <link> icon tags
  try {
    const { response, finalUrl } = await fetchSafe(
      homepageUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
          'User-Agent': userAgent,
        },
        signal,
      },
      {
        proxyBaseUrl: options.proxyBaseUrl,
        maxBytes: MAX_FAVICON_HTML_BYTES,
        allowedContentTypes: FAVICON_HTML_CONTENT_TYPES,
      },
    );

    try {
      probeOrigin = new URL(finalUrl).origin;
    } catch {
      // Keep original probeOrigin
    }

    if (response.ok) {
      const html = await readResponseText(response, MAX_FAVICON_HTML_BYTES);
      const document = new DOMParser().parseFromString(
        html,
        'text/html',
      ) as unknown as Document;
      const htmlIcon = extractHtmlIconUrl(document, finalUrl);
      if (htmlIcon) {
        return htmlIcon;
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Fail open and fall through to /favicon.ico probe if time remains
  }

  if (signal.aborted) return undefined;

  // Step 2: Probe <origin>/favicon.ico (at most 1 request)
  let faviconProbeUrl: string;
  try {
    faviconProbeUrl = new URL('/favicon.ico', probeOrigin).href;
    validatePublicUrl(faviconProbeUrl);
  } catch {
    return undefined;
  }

  try {
    const { response, finalUrl } = await fetchSafe(
      faviconProbeUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'image/*,*/*;q=0.1',
          'User-Agent': userAgent,
        },
        signal,
      },
      {
        proxyBaseUrl: options.proxyBaseUrl,
        maxBytes: MAX_FAVICON_PROBE_BYTES,
      },
    );

    try {
      if (!response.ok) {
        return undefined;
      }

      const rawContentType = (response.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ICON_IMAGE_MIME_RE.test(rawContentType)) {
        return undefined;
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength <= 0) {
          return undefined;
        }
      }

      const safeFinal = safeHttpUrl(finalUrl, faviconProbeUrl);
      if (!safeFinal) return undefined;
      validatePublicUrl(safeFinal);
      return safeFinal;
    } finally {
      await response.body?.cancel();
    }
  } catch {
    return undefined;
  }
}

/**
 * Returns `fetchResult` with a discovered website icon as `imageUrl` when it
 * has none; otherwise returns it unchanged.
 */
export async function withFallbackIcon<
  T extends { imageUrl?: string; link?: string },
>(
  fetchResult: T,
  options: Omit<DiscoverWebsiteIconOptions, 'siteUrl'>,
): Promise<T> {
  if (fetchResult.imageUrl) return fetchResult;
  const imageUrl = await discoverWebsiteIconUrl({
    ...options,
    siteUrl: fetchResult.link,
  });
  return imageUrl ? { ...fetchResult, imageUrl } : fetchResult;
}

function parseSourceMetadataObject(
  sourceMetadata: string | null | undefined,
): Record<string, unknown> {
  if (!sourceMetadata || typeof sourceMetadata !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(sourceMetadata);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Ignore malformed JSON and treat as empty object
  }
  return {};
}

export function extractFaviconRetryAtFromMetadata(
  sourceMetadata: string | null | undefined,
): number | null {
  const parsed = parseSourceMetadataObject(sourceMetadata);
  const value = parsed.faviconRetryAt;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.trunc(value);
}

export function writeFaviconRetryMetadata(
  sourceMetadata: string | null | undefined,
  retryAt: number,
): string {
  const parsed = parseSourceMetadataObject(sourceMetadata);
  if (Number.isFinite(retryAt) && retryAt > 0) {
    parsed.faviconRetryAt = Math.trunc(retryAt);
  } else {
    delete parsed.faviconRetryAt;
  }
  return JSON.stringify(parsed);
}

export function clearFaviconRetryMetadata(
  sourceMetadata: string | null | undefined,
): string {
  const parsed = parseSourceMetadataObject(sourceMetadata);
  if (!Object.hasOwn(parsed, 'faviconRetryAt')) {
    return typeof sourceMetadata === 'string' && sourceMetadata.trim()
      ? sourceMetadata
      : '{}';
  }
  delete parsed.faviconRetryAt;
  return JSON.stringify(parsed);
}
