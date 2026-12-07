import {
  protectSecretEnvelope,
  revealSecretEnvelope,
} from '#lib/server/ai/crypto.ts';

export const UNREADABLE_SECRET_ERROR =
  'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.';
export const UNREADABLE_HEADERS_ERROR =
  'Webhook headers are unreadable. Restore APP_SECRET or replace the encrypted headers.';

export const HEADER_NAME_REGEX = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
export const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
]);

export function isSecretUnreadable(stored: string | null | undefined): boolean {
  return Boolean(stored && !revealSecretEnvelope(stored));
}

export function protectHeaders(
  headers: Record<string, string> | undefined | null,
): string | null {
  if (!headers || Object.keys(headers).length === 0) return null;
  return protectSecretEnvelope(JSON.stringify(headers), null);
}

export function revealHeaders(
  stored: string | null | undefined,
): Record<string, string> | null {
  if (!stored) return {};
  const raw = revealSecretEnvelope(stored);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== 'string') return null;
      if (
        HEADER_NAME_REGEX.test(key) &&
        !FORBIDDEN_CUSTOM_HEADERS.has(key.toLowerCase()) &&
        !/[\r\n\0]/.test(value)
      ) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function isHeadersUnreadable(
  stored: string | null | undefined,
): boolean {
  return Boolean(stored && revealHeaders(stored) === null);
}

export function getUnreadableCredentialError(hook: {
  secret?: string | null;
  headers?: string | null;
}): string | null {
  if (isSecretUnreadable(hook.secret)) {
    return UNREADABLE_SECRET_ERROR;
  }
  if (isHeadersUnreadable(hook.headers)) {
    return UNREADABLE_HEADERS_ERROR;
  }
  return null;
}
