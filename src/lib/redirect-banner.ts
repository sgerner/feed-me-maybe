/**
 * Runtime-neutral helpers for parsing suspended redirect metadata without
 * leaking embedded URL credentials or relying on Node/DOM globals.
 */

function stripTrailingUrlPunctuation(candidate: string): string {
  let trimmed = candidate.trim();
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    if (last === '.' || last === ',' || last === ';' || last === ':') {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (trimmed.match(/\(/g) ?? []).length;
      const closes = (trimmed.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trimmed = trimmed.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return trimmed;
}

export function sanitizeExternalHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return null;
  }
}

export function sanitizeDisplayHttpUrl(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const candidate = stripTrailingUrlPunctuation(rawUrl);
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return null;
  }
}

export function extractRedirectTargetUrlFromError(
  lastError: string | null | undefined,
): string | null {
  if (!lastError || typeof lastError !== 'string') return null;
  const matches = lastError.match(/https?:\/\/[^\s"'<>]+/gi);
  if (!matches || matches.length === 0) return null;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const sanitized = sanitizeDisplayHttpUrl(matches[i]);
    if (sanitized) return sanitized;
  }
  return null;
}

export function formatUrlOriginHost(
  rawUrl: string | null | undefined,
): string | null {
  const sanitized = sanitizeDisplayHttpUrl(rawUrl);
  if (!sanitized) return null;
  try {
    return new URL(sanitized).host || null;
  } catch {
    return null;
  }
}

function parseMetadataObject(
  sourceMetadata: string | null | undefined,
): Record<string, unknown> {
  if (!sourceMetadata || typeof sourceMetadata !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(sourceMetadata);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Ignore malformed metadata JSON and treat as empty object.
  }
  return {};
}

export function extractPendingRedirectUrlFromMetadata(
  sourceMetadata: string | null | undefined,
): string | null {
  const parsed = parseMetadataObject(sourceMetadata);
  if (typeof parsed.pendingRedirectUrl !== 'string') return null;
  return sanitizeDisplayHttpUrl(parsed.pendingRedirectUrl);
}

export function extractPendingRedirectTargetUrl(
  sourceMetadata: string | null | undefined,
  lastError: string | null | undefined,
): string | null {
  return (
    extractPendingRedirectUrlFromMetadata(sourceMetadata) ??
    extractRedirectTargetUrlFromError(lastError)
  );
}

export function writePendingRedirectMetadata(
  sourceMetadata: string | null | undefined,
  targetUrl: string | null | undefined,
): string {
  const next = parseMetadataObject(sourceMetadata);
  const sanitized = sanitizeDisplayHttpUrl(targetUrl);
  if (sanitized) {
    next.pendingRedirectUrl = sanitized;
  } else {
    delete next.pendingRedirectUrl;
  }
  return JSON.stringify(next);
}

export function clearPendingRedirectMetadata(
  sourceMetadata: string | null | undefined,
): string {
  const next = parseMetadataObject(sourceMetadata);
  delete next.pendingRedirectUrl;
  return JSON.stringify(next);
}

const EQUIVALENT_REDDIT_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'new.reddit.com',
  'np.reddit.com',
]);

function parseComparableFeedInputUrl(
  rawUrl: string | null | undefined,
): URL | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const withProtocol = /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    parsed.username = '';
    parsed.password = '';
    return parsed;
  } catch {
    return null;
  }
}

export function isCrossOriginFeedUrlEdit(
  currentFeedUrl: string | null | undefined,
  candidateInputUrl: string | null | undefined,
): boolean {
  const current = parseComparableFeedInputUrl(currentFeedUrl);
  const candidate = parseComparableFeedInputUrl(candidateInputUrl);
  if (!current || !candidate) return false;
  const currentHost = current.hostname.toLowerCase();
  const candidateHost = candidate.hostname.toLowerCase();
  const defaultCurrentPort =
    current.port === '' ||
    (current.protocol === 'https:' && current.port === '443') ||
    (current.protocol === 'http:' && current.port === '80');
  const defaultCandidatePort =
    candidate.port === '' ||
    (candidate.protocol === 'https:' && candidate.port === '443') ||
    (candidate.protocol === 'http:' && candidate.port === '80');
  if (
    defaultCurrentPort &&
    defaultCandidatePort &&
    EQUIVALENT_REDDIT_HOSTS.has(currentHost) &&
    EQUIVALENT_REDDIT_HOSTS.has(candidateHost)
  ) {
    return false;
  }
  return current.origin !== candidate.origin;
}

export function extractClientUrlCredentials(rawUrl: string): {
  cleanUrl: string;
  origin: string | null;
  username: string;
  password: string;
} {
  const trimmed = rawUrl.trim();
  if (/^@[a-z0-9_.-]+@[^/\s?#]+\/?$/i.test(trimmed)) {
    return { cleanUrl: trimmed, origin: null, username: '', password: '' };
  }
  const unwrapped = /^feed:(https?:\/\/.+)$/i.test(trimmed)
    ? trimmed.replace(/^feed:/i, '')
    : /^feed:\/\/(.+)$/i.test(trimmed)
      ? /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed.slice(7))
        ? trimmed.slice(7)
        : /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed.slice(7))
          ? trimmed.slice(7)
          : `https://${trimmed.slice(7)}`
      : trimmed;
  try {
    const parsed = new URL(unwrapped);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { cleanUrl: trimmed, origin: null, username: '', password: '' };
    }
    let username = '';
    let password = '';
    if (parsed.username) {
      try {
        username = decodeURIComponent(parsed.username);
      } catch {
        username = parsed.username;
      }
    }
    if (parsed.password) {
      try {
        password = decodeURIComponent(parsed.password);
      } catch {
        password = parsed.password;
      }
    }
    return {
      cleanUrl: `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`,
      origin: parsed.origin,
      username,
      password,
    };
  } catch {
    return { cleanUrl: trimmed, origin: null, username: '', password: '' };
  }
}

export const PERMANENT_CONFIG_SUSPENDED_REASONS = [
  'gone_410',
  'auth_redirect',
  'duplicate_redirect',
] as const;

export const CONFIG_SUSPENDED_REASONS = [
  ...PERMANENT_CONFIG_SUSPENDED_REASONS,
  'credentials_unreadable',
] as const;

export function isPermanentConfigSuspendedReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  return (PERMANENT_CONFIG_SUSPENDED_REASONS as readonly string[]).includes(
    reason.trim(),
  );
}

export function isConfigSuspendedReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  return (CONFIG_SUSPENDED_REASONS as readonly string[]).includes(
    reason.trim(),
  );
}
