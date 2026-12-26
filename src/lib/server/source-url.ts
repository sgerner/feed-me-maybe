import { validatePublicUrl } from '#lib/server/network.ts';
import { isOutboundTrackingParam } from '#lib/utils/tracking-url.ts';

export function normalizeSourceUrl(
  value: string,
  stripTracking = false,
  preserveFragment = false,
): string {
  if (!value) return '';
  try {
    const url = new URL(value.trim());
    if (!preserveFragment) url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === 'http:' && url.port === '80') url.port = '';
    if (url.protocol === 'https:' && url.port === '443') url.port = '';

    if (stripTracking) {
      for (const key of [...url.searchParams.keys()]) {
        if (isOutboundTrackingParam(key)) {
          url.searchParams.delete(key);
        }
      }
    }

    const sortedParams = [...url.searchParams.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    url.search = '';
    for (const [key, val] of sortedParams) url.searchParams.append(key, val);

    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.href;
  } catch {
    return value.trim();
  }
}

const CANONICAL_AGGREGATOR_PARAM_RE = /^(?:ref|source|src)$/i;

/**
 * Canonicalizes an article URL for cross-feed story clustering by reusing
 * `normalizeSourceUrl` (stripping outbound tracking parameters, default ports,
 * and fragments, lowercasing scheme/host, and sorting query parameters) and
 * additionally removing common aggregator referral params and trailing slashes
 * while preserving case-sensitive path segments and query keys/values.
 */
export function canonicalizeArticleUrl(
  value: string | null | undefined,
): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const normalized = normalizeSourceUrl(trimmed, true, false);
  try {
    const parsed = new URL(normalized);
    for (const key of [...parsed.searchParams.keys()]) {
      if (CANONICAL_AGGREGATOR_PARAM_RE.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return normalized.replace(/\/+$/, '');
  }
}

/**
 * Resolves the canonical story URL for cross-feed clustering, preferring
 * `external_url` on link-aggregator entries and falling back to `url`.
 */
export function resolveCanonicalStoryUrl(article: {
  url?: string | null;
  external_url?: string | null;
}): string {
  const external = canonicalizeArticleUrl(article.external_url);
  if (external) return external;
  return canonicalizeArticleUrl(article.url);
}

/**
 * Returns the exact SQLite expression indexed by `idx_articles_canonical_url`
 * for fast coarse canonical story URL lookups.
 */
export function canonicalUrlBucketSqlExpression(alias?: string): string {
  const prefix = alias ? `${alias}.` : '';
  const raw = `COALESCE(NULLIF(TRIM(${prefix}external_url), ''), TRIM(${prefix}url))`;
  return `LOWER(RTRIM(CASE WHEN INSTR(${raw}, '?') > 0 AND (INSTR(${raw}, '#') = 0 OR INSTR(${raw}, '?') < INSTR(${raw}, '#')) THEN SUBSTR(${raw}, 1, INSTR(${raw}, '?') - 1) WHEN INSTR(${raw}, '#') > 0 THEN SUBSTR(${raw}, 1, INSTR(${raw}, '#') - 1) ELSE ${raw} END, '/'))`;
}

/**
 * Computes the coarse bucket key matching `idx_articles_canonical_url` in
 * SQLite (including SQLite's ASCII-only `LOWER()` semantics).
 */
export function computeCanonicalUrlBucket(article: {
  url?: string | null;
  external_url?: string | null;
}): string {
  const external =
    typeof article.external_url === 'string' ? article.external_url.trim() : '';
  const raw =
    external || (typeof article.url === 'string' ? article.url.trim() : '');
  if (!raw) return '';
  const qIdx = raw.indexOf('?');
  const hIdx = raw.indexOf('#');
  let stripped = raw;
  if (qIdx >= 0 && (hIdx < 0 || qIdx < hIdx)) {
    stripped = raw.slice(0, qIdx);
  } else if (hIdx >= 0) {
    stripped = raw.slice(0, hIdx);
  }
  return stripped
    .replace(/\/+$/, '')
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

const MASTODON_HANDLE_RE =
  /^@([a-z0-9_.-]+)@((?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?)\/?$/i;

const BSKY_SOCIAL_HANDLE_RE =
  /^@?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.bsky\.social)\/?$/i;

const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;
const DID_WEB_RE =
  /^did:web:([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

export function isPublicBlueskyDomain(domain: string): boolean {
  if (domain.length === 0 || domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  const tld = labels.at(-1) ?? '';
  if (tld.length < 2 || !/[a-z]/i.test(tld)) return false;
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) {
      return false;
    }
  }
  try {
    validatePublicUrl(`https://${domain}`);
    return true;
  } catch {
    return false;
  }
}

export function normalizeBlueskyDid(value: string): string | null {
  if (DID_PLC_RE.test(value)) {
    return value;
  }

  const didWebMatch = DID_WEB_RE.exec(value);
  if (didWebMatch) {
    const domain = didWebMatch[1].toLowerCase();
    if (isPublicBlueskyDomain(domain)) {
      return `did:web:${domain}`;
    }
  }

  return null;
}

export function normalizeExplicitFeedUriOrHandle(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  const feedHttpMatch = /^(?:web\+)?feed:(https?:\/\/.+)$/i.exec(trimmed);
  if (feedHttpMatch) {
    return feedHttpMatch[1].trim();
  }

  const feedSlashesMatch = /^(?:web\+)?feed:\/\/(.*)$/i.exec(trimmed);
  if (feedSlashesMatch) {
    const inner = feedSlashesMatch[1].trim();
    if (!inner) return trimmed;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(inner)) {
      return inner;
    }
    return `https://${inner}`;
  }

  const mastodonMatch = MASTODON_HANDLE_RE.exec(trimmed);
  if (mastodonMatch) {
    const [, username, domain] = mastodonMatch;
    return `https://${domain.toLowerCase()}/@${username}.rss`;
  }

  const bskyHandleMatch = BSKY_SOCIAL_HANDLE_RE.exec(trimmed);
  if (bskyHandleMatch) {
    const handle = bskyHandleMatch[1].toLowerCase();
    if (handle.length <= 253) {
      return `https://bsky.app/profile/${handle}/rss`;
    }
  }

  const normalizedDid = normalizeBlueskyDid(trimmed);
  if (normalizedDid) {
    return `https://bsky.app/profile/${normalizedDid}/rss`;
  }

  return trimmed;
}

export function normalizeFeedInputUrl(value: string): string {
  const trimmed = normalizeExplicitFeedUriOrHandle(value);
  if (!trimmed) return '';

  if (/^\/?(?:r|u)\//i.test(trimmed)) {
    return `https://www.reddit.com/${trimmed.replace(/^\/+/, '')}`;
  }

  if (trimmed.startsWith('/')) {
    return trimmed;
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }

  const colonMatch = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(trimmed);
  if (colonMatch) {
    const [, prefix, rest] = colonMatch;
    const isHostPort =
      (prefix.includes('.') || prefix.toLowerCase() === 'localhost') &&
      /^\d+(?:[/?#]|$)/.test(rest);
    if (!isHostPort) {
      return trimmed;
    }
  }

  return `https://${trimmed}`;
}

export function normalizeFeedSourceUrl(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return value.trim();
    }
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === 'http:' && url.port === '80') url.port = '';
    if (url.protocol === 'https:' && url.port === '443') url.port = '';
    return url.href;
  } catch {
    return value.trim();
  }
}
