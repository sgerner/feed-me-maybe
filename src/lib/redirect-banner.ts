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

export function extractClientUrlCredentials(rawUrl: string): {
  cleanUrl: string;
  origin: string | null;
  username: string;
  password: string;
} {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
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
