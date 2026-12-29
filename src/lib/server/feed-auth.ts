import crypto from 'node:crypto';
import {
  protectSecretEnvelope,
  revealSecretEnvelope,
} from '#lib/server/ai/crypto.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import {
  FORBIDDEN_CUSTOM_HEADERS,
  HEADER_NAME_REGEX,
} from '#lib/server/webhook-credentials.ts';

function hasHeaderControlChars(value: string): boolean {
  return (
    value.includes('\r') || value.includes('\n') || value.includes('\u0000')
  );
}

function hasDisallowedHeaderValueChars(value: string): boolean {
  if (hasHeaderControlChars(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Above U+00FF, fetch rejects the value with an error message that quotes it.
    if ((code < 0x20 && code !== 0x09) || code === 0x7f || code > 0xff) {
      return true;
    }
  }
  return false;
}

export const MAX_FEED_AUTH_USERNAME_LENGTH = 256;
export const MAX_FEED_AUTH_PASSWORD_LENGTH = 512;
export const MAX_FEED_USER_AGENT_LENGTH = 512;
export const MAX_FEED_COOKIE_HEADER_LENGTH = 4096;
export const MAX_FEED_CUSTOM_HEADERS_COUNT = 20;
export const MAX_FEED_CUSTOM_HEADERS_BYTES = 8192;
export const MAX_FEED_CUSTOM_HEADER_NAME_LENGTH = 128;
export const MAX_FEED_CUSTOM_HEADER_VALUE_LENGTH = 4096;

export const FORBIDDEN_FEED_CUSTOM_HEADERS = new Set([
  ...FORBIDDEN_CUSTOM_HEADERS,
  'cookie',
  'user-agent',
]);

export const UNREADABLE_FEED_PASSWORD_ERROR =
  'Feed Basic Auth password is unreadable. Restore APP_SECRET or replace the password.';
export const UNREADABLE_FEED_COOKIE_ERROR =
  'Feed Cookie header is unreadable. Restore APP_SECRET or replace the cookie.';
export const UNREADABLE_FEED_CUSTOM_HEADERS_ERROR =
  'Feed custom headers are unreadable. Restore APP_SECRET or replace the custom headers.';
export const CONFLICTING_AUTHORIZATION_ERROR =
  'Cannot combine HTTP Basic Auth credentials with a custom Authorization header. Clear one before saving.';
export const CREDENTIALS_UNREADABLE_SUSPENDED_REASON = 'credentials_unreadable';

export type FeedAuthField =
  | 'auth_username'
  | 'auth_password'
  | 'cookie_header'
  | 'user_agent'
  | 'custom_headers';

export type FeedAuthValidationResult<T = string> =
  | { valid: true; value: T }
  | { valid: false; error: string; field: FeedAuthField };

export type FeedStoredAuthRow = {
  url?: string | null;
  auth_username?: string | null;
  auth_password?: string | null;
  cookie_header?: string | null;
  user_agent?: string | null;
  custom_headers?: string | null;
  poll_suspended_reason?: string | null;
};

export type FeedSecretReadability = {
  hasAuthPassword: boolean;
  authPasswordUnreadable: boolean;
  hasCookieHeader: boolean;
  cookieHeaderUnreadable: boolean;
  hasCustomHeaders: boolean;
  customHeadersUnreadable: boolean;
  customHeaderNames: string[];
  hasAnyStoredSecret: boolean;
  hasUnreadableSecret: boolean;
  unreadableField: 'auth_password' | 'cookie_header' | 'custom_headers' | null;
  unreadableError: string | null;
  authPassword: string;
  cookieHeader: string;
  customHeaders: Record<string, string>;
};

export type ResolvedFeedOutboundHeaders = {
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
  hasSensitiveAuthHeaders: boolean;
};

type PublisherArticleAuthOptions = {
  feedOrigin?: string;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
};

function buildFeedAuthFingerprint(value: string): string {
  const appSecret = readPrivateEnv('APP_SECRET');
  if (!appSecret || appSecret.length < 32) {
    throw new Error(
      'APP_SECRET must be set to a random value of at least 32 characters before storing encrypted credentials.',
    );
  }
  return crypto
    .createHmac('sha256', appSecret)
    .update(value, 'utf8')
    .digest('hex');
}

function safeDecodeUrlComponent(value: string): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function protectFeedSecret(secret: string | undefined | null): string {
  return protectSecretEnvelope(secret, '');
}

export function revealFeedSecret(stored: string | undefined | null): string {
  return revealSecretEnvelope(stored, '');
}

export function protectFeedCustomHeaders(
  headers: Record<string, string> | undefined | null,
): string {
  if (!headers || Object.keys(headers).length === 0) return '';
  return protectFeedSecret(JSON.stringify(headers));
}

export function revealFeedCustomHeaders(
  stored: string | undefined | null,
): Record<string, string> | null {
  if (!stored) return {};
  const raw = revealFeedSecret(stored);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const out: Record<string, string> = {};
    const seenLower = new Set<string>();
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== 'string') return null;
      const lower = key.toLowerCase();
      if (
        HEADER_NAME_REGEX.test(key) &&
        !FORBIDDEN_FEED_CUSTOM_HEADERS.has(lower) &&
        !hasDisallowedHeaderValueChars(value) &&
        !seenLower.has(lower)
      ) {
        seenLower.add(lower);
        out[key] = value;
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function hasCustomAuthorizationHeader(
  headers: Record<string, string> | undefined | null,
): boolean {
  if (!headers) return false;
  return Object.keys(headers).some(
    (name) => name.toLowerCase() === 'authorization',
  );
}

export function validateNoConflictingAuthorization(input: {
  authUsername?: string | null;
  authPassword?: string | null;
  customHeaders?: Record<string, string> | null;
}): FeedAuthValidationResult<true> {
  const hasBasicAuth = Boolean(
    input.authUsername?.trim() || input.authPassword,
  );
  if (hasBasicAuth && hasCustomAuthorizationHeader(input.customHeaders)) {
    return {
      valid: false,
      error: CONFLICTING_AUTHORIZATION_ERROR,
      field: 'custom_headers',
    };
  }
  return { valid: true, value: true };
}

export function applyCustomHeadersToRecord(
  target: Record<string, string>,
  customHeaders: Record<string, string> | undefined,
  options: { hasAuthorization?: boolean } = {},
): void {
  if (!customHeaders) return;
  for (const [name, value] of Object.entries(customHeaders)) {
    const lower = name.toLowerCase();
    if (FORBIDDEN_FEED_CUSTOM_HEADERS.has(lower)) continue;
    if (lower === 'authorization' && options.hasAuthorization) continue;
    for (const existingKey of Object.keys(target)) {
      if (existingKey.toLowerCase() === lower) {
        delete target[existingKey];
      }
    }
    target[name] = value;
  }
}

export function inspectStoredFeedSecrets(
  row:
    | Pick<
        FeedStoredAuthRow,
        'auth_password' | 'cookie_header' | 'custom_headers'
      >
    | null
    | undefined,
): FeedSecretReadability {
  const rawPassword =
    typeof row?.auth_password === 'string' ? row.auth_password : '';
  const authPassword = revealFeedSecret(rawPassword);
  const authPasswordUnreadable = Boolean(rawPassword && !authPassword);
  const hasAuthPassword = Boolean(authPassword);

  const rawCookie =
    typeof row?.cookie_header === 'string' ? row.cookie_header : '';
  const cookieHeader = revealFeedSecret(rawCookie);
  const cookieHeaderUnreadable = Boolean(rawCookie && !cookieHeader);
  const hasCookieHeader = Boolean(cookieHeader.trim());

  const rawCustomHeaders =
    typeof row?.custom_headers === 'string' ? row.custom_headers : '';
  const revealedCustomHeaders = rawCustomHeaders
    ? revealFeedCustomHeaders(rawCustomHeaders)
    : {};
  const customHeadersUnreadable = Boolean(
    rawCustomHeaders && revealedCustomHeaders === null,
  );
  const customHeaders = revealedCustomHeaders ?? {};
  const customHeaderNames = Object.keys(customHeaders);
  const hasCustomHeaders = customHeaderNames.length > 0;

  const hasAnyStoredSecret = Boolean(
    rawPassword || rawCookie || rawCustomHeaders,
  );
  const hasUnreadableSecret =
    authPasswordUnreadable || cookieHeaderUnreadable || customHeadersUnreadable;
  const unreadableField = authPasswordUnreadable
    ? 'auth_password'
    : cookieHeaderUnreadable
      ? 'cookie_header'
      : customHeadersUnreadable
        ? 'custom_headers'
        : null;
  const unreadableError = authPasswordUnreadable
    ? UNREADABLE_FEED_PASSWORD_ERROR
    : cookieHeaderUnreadable
      ? UNREADABLE_FEED_COOKIE_ERROR
      : customHeadersUnreadable
        ? UNREADABLE_FEED_CUSTOM_HEADERS_ERROR
        : null;

  return {
    hasAuthPassword,
    authPasswordUnreadable,
    hasCookieHeader,
    cookieHeaderUnreadable,
    hasCustomHeaders,
    customHeadersUnreadable,
    customHeaderNames,
    hasAnyStoredSecret,
    hasUnreadableSecret,
    unreadableField,
    unreadableError,
    authPassword,
    cookieHeader,
    customHeaders,
  };
}

export function hasStoredSensitiveFeedCredentials(
  row:
    | Pick<
        FeedStoredAuthRow,
        'auth_username' | 'auth_password' | 'cookie_header' | 'custom_headers'
      >
    | null
    | undefined,
): boolean {
  if (!row) return false;
  const hasUsername =
    typeof row.auth_username === 'string' &&
    row.auth_username.trim().length > 0;
  const hasPassword =
    typeof row.auth_password === 'string' && row.auth_password.length > 0;
  const hasCookie =
    typeof row.cookie_header === 'string' && row.cookie_header.length > 0;
  const hasCustom =
    typeof row.custom_headers === 'string' && row.custom_headers.length > 0;
  return hasUsername || hasPassword || hasCookie || hasCustom;
}

export function extractFeedUrlCredentials(rawUrl: string): {
  cleanUrl: string;
  username: string;
  password: string;
  hadEmbeddedCredentials: boolean;
} {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return {
        cleanUrl: trimmed,
        username: '',
        password: '',
        hadEmbeddedCredentials: false,
      };
    }
    const hadEmbeddedCredentials = Boolean(parsed.username || parsed.password);
    if (!hadEmbeddedCredentials) {
      return {
        cleanUrl: parsed.href,
        username: '',
        password: '',
        hadEmbeddedCredentials: false,
      };
    }
    const username = safeDecodeUrlComponent(parsed.username);
    const password = safeDecodeUrlComponent(parsed.password);
    parsed.username = '';
    parsed.password = '';
    return {
      cleanUrl: parsed.href,
      username,
      password,
      hadEmbeddedCredentials: true,
    };
  } catch {
    return {
      cleanUrl: trimmed,
      username: '',
      password: '',
      hadEmbeddedCredentials: false,
    };
  }
}

export function redactUrlCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const nestedFeedMatch = /^(feed:)(https?:\/\/[\s\S]*)$/i.exec(trimmed);
  if (nestedFeedMatch) {
    const redactedInner = redactUrlCredentials(nestedFeedMatch[2]);
    return redactedInner === nestedFeedMatch[2]
      ? rawUrl
      : `${nestedFeedMatch[1]}${redactedInner}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.username && !parsed.password) {
      return /\/\/[^/\s?#]+@/.test(rawUrl)
        ? rawUrl.replace(/\/\/[^/\s?#]+@/g, '//')
        : rawUrl;
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return rawUrl.replace(/\/\/[^/\s?#]+@/g, '//');
  }
}

function validateFeedHeaderField(
  input: unknown,
  options: {
    field: FeedAuthField;
    label: string;
    maxLength: number;
    trim?: boolean;
    disallowColon?: boolean;
  },
): FeedAuthValidationResult<string> {
  if (input === undefined || input === null) {
    return { valid: true, value: '' };
  }
  if (typeof input !== 'string') {
    return {
      valid: false,
      error: `${options.field} must be a string`,
      field: options.field,
    };
  }
  if (hasHeaderControlChars(input)) {
    return {
      valid: false,
      error: `${options.label} must not contain CR, LF, or null characters`,
      field: options.field,
    };
  }
  const normalized = options.trim === false ? input : input.trim();
  if (options.disallowColon && normalized.includes(':')) {
    return {
      valid: false,
      error: 'Basic Auth username must not contain a colon (:)',
      field: options.field,
    };
  }
  if (normalized.length > options.maxLength) {
    return {
      valid: false,
      error: `${options.label} must be ${options.maxLength} characters or fewer`,
      field: options.field,
    };
  }
  return { valid: true, value: normalized };
}

export function validateFeedAuthUsername(
  input: unknown,
): FeedAuthValidationResult<string> {
  return validateFeedHeaderField(input, {
    field: 'auth_username',
    label: 'Username',
    maxLength: MAX_FEED_AUTH_USERNAME_LENGTH,
    trim: true,
    disallowColon: true,
  });
}

export function validateFeedAuthPassword(
  input: unknown,
): FeedAuthValidationResult<string> {
  return validateFeedHeaderField(input, {
    field: 'auth_password',
    label: 'Password',
    maxLength: MAX_FEED_AUTH_PASSWORD_LENGTH,
    trim: false,
  });
}

export function validateFeedCookieHeader(
  input: unknown,
): FeedAuthValidationResult<string> {
  return validateFeedHeaderField(input, {
    field: 'cookie_header',
    label: 'Cookie header',
    maxLength: MAX_FEED_COOKIE_HEADER_LENGTH,
    trim: true,
  });
}

export function validateFeedUserAgent(
  input: unknown,
): FeedAuthValidationResult<string> {
  return validateFeedHeaderField(input, {
    field: 'user_agent',
    label: 'User-Agent',
    maxLength: MAX_FEED_USER_AGENT_LENGTH,
    trim: true,
  });
}

function validateHeaderEntry(
  rawName: string,
  rawValue: string,
  seenLower: Set<string>,
): FeedAuthValidationResult<{ name: string; value: string }> {
  if (
    hasHeaderControlChars(rawName) ||
    hasDisallowedHeaderValueChars(rawValue)
  ) {
    return {
      valid: false,
      error:
        'Custom headers must not contain CR, LF, control characters, or characters outside Latin-1',
      field: 'custom_headers',
    };
  }
  const name = rawName.trim();
  const value = rawValue.trim();
  if (!name || name.length > MAX_FEED_CUSTOM_HEADER_NAME_LENGTH) {
    return {
      valid: false,
      error: `Custom header names must be between 1 and ${MAX_FEED_CUSTOM_HEADER_NAME_LENGTH} characters`,
      field: 'custom_headers',
    };
  }
  if (!HEADER_NAME_REGEX.test(name)) {
    return {
      valid: false,
      error: `Invalid custom header name "${name}"`,
      field: 'custom_headers',
    };
  }
  const lower = name.toLowerCase();
  if (lower === 'cookie') {
    return {
      valid: false,
      error:
        'Use the dedicated Cookie header field instead of setting Cookie in custom headers',
      field: 'custom_headers',
    };
  }
  if (lower === 'user-agent') {
    return {
      valid: false,
      error:
        'Use the dedicated Custom User-Agent field instead of setting User-Agent in custom headers',
      field: 'custom_headers',
    };
  }
  if (FORBIDDEN_FEED_CUSTOM_HEADERS.has(lower)) {
    return {
      valid: false,
      error: `Header "${name}" is not allowed in custom headers`,
      field: 'custom_headers',
    };
  }
  if (seenLower.has(lower)) {
    return {
      valid: false,
      error: `Duplicate custom header "${name}"`,
      field: 'custom_headers',
    };
  }
  if (!value) {
    return {
      valid: false,
      error: `Custom header "${name}" must include a value`,
      field: 'custom_headers',
    };
  }
  if (value.length > MAX_FEED_CUSTOM_HEADER_VALUE_LENGTH) {
    return {
      valid: false,
      error: `Custom header "${name}" value must be ${MAX_FEED_CUSTOM_HEADER_VALUE_LENGTH} characters or fewer`,
      field: 'custom_headers',
    };
  }
  seenLower.add(lower);
  return { valid: true, value: { name, value } };
}

export function parseAndValidateFeedCustomHeaders(
  input: unknown,
): FeedAuthValidationResult<Record<string, string>> {
  if (input === undefined || input === null) {
    return { valid: true, value: {} };
  }

  const out: Record<string, string> = {};
  const seenLower = new Set<string>();

  if (typeof input === 'string') {
    if (input.includes('\u0000')) {
      return {
        valid: false,
        error: 'Custom headers must not contain CR, LF, or control characters',
        field: 'custom_headers',
      };
    }
    if (Buffer.byteLength(input, 'utf8') > MAX_FEED_CUSTOM_HEADERS_BYTES * 2) {
      return {
        valid: false,
        error: `Custom headers must be ${MAX_FEED_CUSTOM_HEADERS_BYTES} bytes or fewer`,
        field: 'custom_headers',
      };
    }
    const lines = input.split(/\r\n|\n/);
    for (const line of lines) {
      if (line.includes('\r')) {
        return {
          valid: false,
          error:
            'Custom headers must not contain CR, LF, or control characters',
          field: 'custom_headers',
        };
      }
      if (!line.trim()) continue;
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) {
        return {
          valid: false,
          error: 'Each custom header must be formatted as "Name: Value"',
          field: 'custom_headers',
        };
      }
      const validated = validateHeaderEntry(
        line.slice(0, colonIdx),
        line.slice(colonIdx + 1),
        seenLower,
      );
      if (!validated.valid) return validated;
      out[validated.value.name] = validated.value.value;
      if (Object.keys(out).length > MAX_FEED_CUSTOM_HEADERS_COUNT) {
        return {
          valid: false,
          error: `At most ${MAX_FEED_CUSTOM_HEADERS_COUNT} custom headers are allowed`,
          field: 'custom_headers',
        };
      }
    }
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    for (const [rawName, rawValue] of Object.entries(
      input as Record<string, unknown>,
    )) {
      if (typeof rawValue !== 'string') {
        return {
          valid: false,
          error: 'Custom header values must be strings',
          field: 'custom_headers',
        };
      }
      const validated = validateHeaderEntry(rawName, rawValue, seenLower);
      if (!validated.valid) return validated;
      out[validated.value.name] = validated.value.value;
      if (Object.keys(out).length > MAX_FEED_CUSTOM_HEADERS_COUNT) {
        return {
          valid: false,
          error: `At most ${MAX_FEED_CUSTOM_HEADERS_COUNT} custom headers are allowed`,
          field: 'custom_headers',
        };
      }
    }
  } else {
    return {
      valid: false,
      error: 'custom_headers must be a string or header map',
      field: 'custom_headers',
    };
  }

  if (
    Object.keys(out).length > 0 &&
    Buffer.byteLength(JSON.stringify(out), 'utf8') >
      MAX_FEED_CUSTOM_HEADERS_BYTES
  ) {
    return {
      valid: false,
      error: `Custom headers must be ${MAX_FEED_CUSTOM_HEADERS_BYTES} bytes or fewer`,
      field: 'custom_headers',
    };
  }

  return { valid: true, value: out };
}

export function buildBasicAuthorizationHeader(
  username: string | null | undefined,
  password: string | null | undefined,
): string | undefined {
  const cleanUser = username ?? '';
  const cleanPass = password ?? '';
  if (!cleanUser && !cleanPass) return undefined;
  const encoded = Buffer.from(`${cleanUser}:${cleanPass}`, 'utf8').toString(
    'base64',
  );
  return `Basic ${encoded}`;
}

export function resolvePlainFeedOutboundHeaders(input: {
  authUsername?: string | null;
  authPassword?: string | null;
  cookieHeader?: string | null;
  userAgent?: string | null;
  customHeaders?: Record<string, string> | null;
}): ResolvedFeedOutboundHeaders {
  const authorization = buildBasicAuthorizationHeader(
    input.authUsername,
    input.authPassword,
  );
  const cookie = input.cookieHeader?.trim() || undefined;
  const userAgent = input.userAgent?.trim() || undefined;
  const customHeaders =
    input.customHeaders && Object.keys(input.customHeaders).length > 0
      ? { ...input.customHeaders }
      : undefined;
  return {
    ...(authorization ? { authorization } : {}),
    ...(cookie ? { cookie } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(customHeaders ? { customHeaders } : {}),
    hasSensitiveAuthHeaders: Boolean(authorization || cookie || customHeaders),
  };
}

export function resolveStoredFeedOutboundHeaders(
  row: FeedStoredAuthRow,
  options: { strictSecretRead?: boolean } = {},
): ResolvedFeedOutboundHeaders {
  const inspected = inspectStoredFeedSecrets(row);
  if (options.strictSecretRead && inspected.unreadableError) {
    throw new Error(inspected.unreadableError);
  }
  return resolvePlainFeedOutboundHeaders({
    authUsername: row.auth_username,
    authPassword: inspected.authPassword,
    cookieHeader: inspected.cookieHeader,
    userAgent: row.user_agent,
    customHeaders: inspected.customHeaders,
  });
}

export function getHttpOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isSameHttpOrigin(
  candidateUrl: string | null | undefined,
  referenceUrl: string | null | undefined,
): boolean {
  const candidateOrigin = getHttpOrigin(candidateUrl);
  const referenceOrigin = getHttpOrigin(referenceUrl);
  if (!candidateOrigin || !referenceOrigin) return false;
  return candidateOrigin === referenceOrigin;
}

export type DraftFeedPublisherAuthInput = {
  feedUrl?: string;
  embeddedUsername?: string;
  embeddedPassword?: string;
  hadEmbeddedUrlCredentials?: boolean;
  authUsername?: string | null;
  hasAuthUsername?: boolean;
  authPassword?: string | null;
  clearAuthPassword?: boolean;
  cookieHeader?: string | null;
  clearCookieHeader?: boolean;
  userAgent?: string | null;
  hasUserAgent?: boolean;
  customHeaders?: Record<string, string> | null;
  clearCustomHeaders?: boolean;
};

export type ResolvedDraftOrStoredPublisherAuth = {
  options?: PublisherArticleAuthOptions;
  hasSensitiveHeaders: boolean;
  hasStoredCredentials: boolean;
  unreadableError?: string;
  secrets: string[];
};

export function resolveDraftOrStoredFeedPublisherAuth(
  storedRow: FeedStoredAuthRow | null | undefined,
  targetUrl: string,
  draft?: DraftFeedPublisherAuthInput,
): ResolvedDraftOrStoredPublisherAuth {
  const hasStoredCredentials = hasStoredSensitiveFeedCredentials(storedRow);
  const inspected = inspectStoredFeedSecrets(storedRow);

  const storedFeedUrl = storedRow?.url?.trim() || '';
  const draftFeedUrl = draft?.feedUrl?.trim() || '';
  const effectiveFeedUrl = draftFeedUrl || storedFeedUrl;
  const draftUrlCrossedOrigin = Boolean(
    draftFeedUrl &&
    storedFeedUrl &&
    !isSameHttpOrigin(draftFeedUrl, storedFeedUrl),
  );

  const explicitDraftPassword =
    typeof draft?.authPassword === 'string' && draft.authPassword.length > 0
      ? draft.authPassword
      : '';
  const embeddedDraftPassword = draft?.embeddedPassword ?? '';
  const clearPassword = Boolean(
    draft?.clearAuthPassword || draft?.authPassword === null,
  );

  const explicitDraftCookie =
    typeof draft?.cookieHeader === 'string' &&
    draft.cookieHeader.trim().length > 0
      ? draft.cookieHeader.trim()
      : '';
  const clearCookie = Boolean(
    draft?.clearCookieHeader || draft?.cookieHeader === null,
  );

  const explicitDraftCustomHeaders =
    draft?.customHeaders && Object.keys(draft.customHeaders).length > 0
      ? draft.customHeaders
      : null;
  const clearCustomHeaders = Boolean(
    draft?.clearCustomHeaders || draft?.customHeaders === null,
  );

  const secrets = Array.from(
    new Set(
      [
        inspected.authPassword,
        inspected.cookieHeader.trim(),
        ...Object.values(inspected.customHeaders),
        explicitDraftPassword,
        embeddedDraftPassword,
        explicitDraftCookie,
        ...(explicitDraftCustomHeaders
          ? Object.values(explicitDraftCustomHeaders)
          : []),
      ].filter(Boolean),
    ),
  );

  const usesStoredPassword =
    !explicitDraftPassword &&
    !embeddedDraftPassword &&
    !clearPassword &&
    !draftUrlCrossedOrigin;
  const usesStoredCookie =
    !explicitDraftCookie && !clearCookie && !draftUrlCrossedOrigin;
  const usesStoredCustomHeaders =
    !explicitDraftCustomHeaders &&
    !clearCustomHeaders &&
    !draftUrlCrossedOrigin;

  if (usesStoredPassword && inspected.authPasswordUnreadable) {
    return {
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      unreadableError: UNREADABLE_FEED_PASSWORD_ERROR,
      secrets,
    };
  }
  if (usesStoredCookie && inspected.cookieHeaderUnreadable) {
    return {
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      unreadableError: UNREADABLE_FEED_COOKIE_ERROR,
      secrets,
    };
  }
  if (usesStoredCustomHeaders && inspected.customHeadersUnreadable) {
    return {
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      unreadableError: UNREADABLE_FEED_CUSTOM_HEADERS_ERROR,
      secrets,
    };
  }

  let authUsername = '';
  if (draft?.hasAuthUsername) {
    const draftUsername = draft.authUsername?.trim() || '';
    authUsername =
      !draftUsername && draft.hadEmbeddedUrlCredentials
        ? (draft.embeddedUsername?.trim() ?? '')
        : draftUsername;
  } else if (draft?.hadEmbeddedUrlCredentials) {
    authUsername = draft.embeddedUsername?.trim() ?? '';
  } else if (!draftUrlCrossedOrigin) {
    authUsername = storedRow?.auth_username?.trim() || '';
  }

  const authPassword = explicitDraftPassword
    ? explicitDraftPassword
    : embeddedDraftPassword
      ? embeddedDraftPassword
      : usesStoredPassword
        ? inspected.authPassword
        : '';

  const cookieHeader = explicitDraftCookie
    ? explicitDraftCookie
    : usesStoredCookie
      ? inspected.cookieHeader.trim()
      : '';

  const effectiveCustomHeaders = explicitDraftCustomHeaders
    ? explicitDraftCustomHeaders
    : usesStoredCustomHeaders && inspected.hasCustomHeaders
      ? inspected.customHeaders
      : undefined;

  const userAgent = draft?.hasUserAgent
    ? draft.userAgent?.trim() || ''
    : storedRow?.user_agent?.trim() || '';

  const feedOrigin = getHttpOrigin(effectiveFeedUrl) ?? '';
  const draftAuthorizesOrigin = Boolean(
    explicitDraftPassword ||
    explicitDraftCookie ||
    explicitDraftCustomHeaders ||
    draft?.hadEmbeddedUrlCredentials ||
    draftUrlCrossedOrigin,
  );
  const allowCredentials =
    Boolean(feedOrigin) &&
    (storedRow?.poll_suspended_reason !== 'auth_redirect' ||
      draftAuthorizesOrigin) &&
    isSameHttpOrigin(targetUrl, feedOrigin);

  const hasEffectiveCredentials = Boolean(
    authUsername || authPassword || cookieHeader || effectiveCustomHeaders,
  );
  const sameOriginCredentialsConfigured =
    Boolean(feedOrigin) &&
    isSameHttpOrigin(targetUrl, feedOrigin) &&
    hasEffectiveCredentials;

  const authorization = allowCredentials
    ? buildBasicAuthorizationHeader(authUsername, authPassword)
    : undefined;
  const cookie = allowCredentials && cookieHeader ? cookieHeader : undefined;
  const customHeaders =
    allowCredentials && effectiveCustomHeaders
      ? { ...effectiveCustomHeaders }
      : undefined;
  const hasSensitiveHeaders = Boolean(
    authorization || cookie || customHeaders || sameOriginCredentialsConfigured,
  );

  if (!authorization && !cookie && !customHeaders && !userAgent) {
    return {
      hasSensitiveHeaders,
      hasStoredCredentials,
      secrets,
    };
  }

  return {
    options: {
      ...(feedOrigin ? { feedOrigin } : {}),
      ...(authorization ? { authorization } : {}),
      ...(cookie ? { cookie } : {}),
      ...(customHeaders ? { customHeaders } : {}),
      ...(userAgent ? { userAgent } : {}),
    },
    hasSensitiveHeaders,
    hasStoredCredentials,
    secrets,
  };
}

export type ValidatedFeedAuthRequestFields = {
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
  customHeaders: Record<string, string>;
  explicitUsernameProvided: boolean;
  explicitPasswordProvided: boolean;
  explicitCustomHeadersProvided: boolean;
};

export function validateFeedAuthRequestFields(
  body: Record<string, unknown>,
):
  | { valid: true; value: ValidatedFeedAuthRequestFields }
  | { valid: false; error: string; field: FeedAuthField } {
  const usernameValidation = validateFeedAuthUsername(body.auth_username);
  if (!usernameValidation.valid) return usernameValidation;

  const passwordValidation = validateFeedAuthPassword(body.auth_password);
  if (!passwordValidation.valid) return passwordValidation;

  const cookieValidation = validateFeedCookieHeader(body.cookie_header);
  if (!cookieValidation.valid) return cookieValidation;

  const userAgentValidation = validateFeedUserAgent(body.user_agent);
  if (!userAgentValidation.valid) return userAgentValidation;

  const customHeadersValidation = parseAndValidateFeedCustomHeaders(
    body.custom_headers,
  );
  if (!customHeadersValidation.valid) return customHeadersValidation;

  const conflictCheck = validateNoConflictingAuthorization({
    authUsername: usernameValidation.value,
    authPassword: passwordValidation.value,
    customHeaders: customHeadersValidation.value,
  });
  if (!conflictCheck.valid) return conflictCheck;

  return {
    valid: true,
    value: {
      authUsername: usernameValidation.value,
      authPassword: passwordValidation.value,
      cookieHeader: cookieValidation.value,
      userAgent: userAgentValidation.value,
      customHeaders: customHeadersValidation.value,
      explicitUsernameProvided: usernameValidation.value.length > 0,
      explicitPasswordProvided: passwordValidation.value.length > 0,
      explicitCustomHeadersProvided:
        Object.keys(customHeadersValidation.value).length > 0,
    },
  };
}

function serializeCustomHeadersForFingerprint(
  customHeaders: Record<string, string> | null | undefined,
): string {
  if (!customHeaders) return '';
  const entries = Object.entries(customHeaders);
  if (entries.length === 0) return '';
  return entries
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name}:${value}`)
    .join('\u0000');
}

export function buildFeedAuthCacheFingerprint(input?: {
  authorization?: string | null;
  cookie?: string | null;
  userAgent?: string | null;
  customHeaders?: Record<string, string> | null;
}): string {
  const authorization = input?.authorization?.trim() ?? '';
  const cookie = input?.cookie?.trim() ?? '';
  const userAgent = input?.userAgent?.trim() ?? '';
  const customHeadersPart = serializeCustomHeadersForFingerprint(
    input?.customHeaders,
  );
  if (!authorization && !cookie && !userAgent && !customHeadersPart) {
    return '';
  }
  const base = `${authorization}\u0000${cookie}\u0000${userAgent}`;
  return buildFeedAuthFingerprint(
    customHeadersPart ? `${base}\u0000${customHeadersPart}` : base,
  );
}

export function buildStoredFeedCrawlAuthFingerprint(
  row: FeedStoredAuthRow | null | undefined,
): string {
  if (!row || row.poll_suspended_reason === 'auth_redirect') {
    return '';
  }
  const inspected = inspectStoredFeedSecrets(row);
  if (inspected.hasUnreadableSecret) {
    return '';
  }
  const authorization =
    buildBasicAuthorizationHeader(row.auth_username, inspected.authPassword) ??
    '';
  const cookie = inspected.cookieHeader.trim();
  const customHeadersPart = serializeCustomHeadersForFingerprint(
    inspected.customHeaders,
  );
  if (!authorization && !cookie && !customHeadersPart) {
    return '';
  }
  const base = `${authorization}\u0000${cookie}`;
  return buildFeedAuthFingerprint(
    customHeadersPart ? `${base}\u0000${customHeadersPart}` : base,
  );
}

export function redactFeedSecrets<
  T extends {
    auth_password?: unknown;
    cookie_header?: unknown;
    custom_headers?: unknown;
    webhook_token_hash?: unknown;
  },
>(
  row: T,
): Omit<
  T,
  'auth_password' | 'cookie_header' | 'custom_headers' | 'webhook_token_hash'
> & {
  has_auth_password: boolean;
  auth_password_unreadable: boolean;
  has_cookie_header: boolean;
  cookie_header_unreadable: boolean;
  has_custom_headers: boolean;
  custom_headers_unreadable: boolean;
  custom_header_names: string[];
} {
  const {
    auth_password,
    cookie_header,
    custom_headers,
    webhook_token_hash: _webhookTokenHash,
    ...rest
  } = row;
  const inspected = inspectStoredFeedSecrets({
    auth_password: typeof auth_password === 'string' ? auth_password : null,
    cookie_header: typeof cookie_header === 'string' ? cookie_header : null,
    custom_headers: typeof custom_headers === 'string' ? custom_headers : null,
  });
  return {
    ...rest,
    has_auth_password: inspected.hasAuthPassword,
    auth_password_unreadable: inspected.authPasswordUnreadable,
    has_cookie_header: inspected.hasCookieHeader,
    cookie_header_unreadable: inspected.cookieHeaderUnreadable,
    has_custom_headers: inspected.hasCustomHeaders,
    custom_headers_unreadable: inspected.customHeadersUnreadable,
    custom_header_names: inspected.customHeaderNames,
  };
}
