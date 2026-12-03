import crypto from 'node:crypto';
import { decrypt, encrypt } from '#lib/server/ai/crypto.ts';

const ENCRYPTED_SECRET_PREFIX = 'v1:';

function hasHeaderControlChars(value: string): boolean {
  return (
    value.includes('\r') || value.includes('\n') || value.includes('\u0000')
  );
}

export const MAX_FEED_AUTH_USERNAME_LENGTH = 256;
export const MAX_FEED_AUTH_PASSWORD_LENGTH = 512;
export const MAX_FEED_USER_AGENT_LENGTH = 512;
export const MAX_FEED_COOKIE_HEADER_LENGTH = 4096;

export type FeedAuthField =
  'auth_username' | 'auth_password' | 'cookie_header' | 'user_agent';

export type FeedAuthValidationResult<T = string> =
  | { valid: true; value: T }
  | { valid: false; error: string; field: FeedAuthField };

export type FeedStoredAuthRow = {
  url?: string | null;
  auth_username?: string | null;
  auth_password?: string | null;
  cookie_header?: string | null;
  user_agent?: string | null;
};

export type ResolvedFeedOutboundHeaders = {
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  hasSensitiveAuthHeaders: boolean;
};

export type PublisherArticleAuthOptions = {
  feedOrigin?: string;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
};

function safeDecodeUrlComponent(value: string): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function protectFeedSecret(secret: string | undefined | null): string {
  if (!secret) return '';
  const { encrypted, nonce } = encrypt(secret);
  return `${ENCRYPTED_SECRET_PREFIX}${nonce}:${encrypted}`;
}

export function revealFeedSecret(stored: string | undefined | null): string {
  if (!stored) return '';
  if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) return stored;
  const separator = stored.indexOf(':', ENCRYPTED_SECRET_PREFIX.length);
  if (separator < 0) return '';
  return decrypt(
    stored.slice(separator + 1),
    stored.slice(ENCRYPTED_SECRET_PREFIX.length, separator),
  );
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
  try {
    const parsed = new URL(rawUrl.trim());
    if (!parsed.username && !parsed.password) return rawUrl;
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return rawUrl.replace(/\/\/[^/\s?#]+@/g, '//');
  }
}

export function validateFeedAuthUsername(
  input: unknown,
): FeedAuthValidationResult<string> {
  if (input === undefined || input === null) {
    return { valid: true, value: '' };
  }
  if (typeof input !== 'string') {
    return {
      valid: false,
      error: 'auth_username must be a string',
      field: 'auth_username',
    };
  }
  if (hasHeaderControlChars(input)) {
    return {
      valid: false,
      error: 'Username must not contain CR, LF, or null characters',
      field: 'auth_username',
    };
  }
  const normalized = input.trim();
  if (!normalized) {
    return { valid: true, value: '' };
  }
  if (normalized.includes(':')) {
    return {
      valid: false,
      error: 'Basic Auth username must not contain a colon (:)',
      field: 'auth_username',
    };
  }
  if (normalized.length > MAX_FEED_AUTH_USERNAME_LENGTH) {
    return {
      valid: false,
      error: `Username must be ${MAX_FEED_AUTH_USERNAME_LENGTH} characters or fewer`,
      field: 'auth_username',
    };
  }
  return { valid: true, value: normalized };
}

export function validateFeedAuthPassword(
  input: unknown,
): FeedAuthValidationResult<string> {
  if (input === undefined || input === null) {
    return { valid: true, value: '' };
  }
  if (typeof input !== 'string') {
    return {
      valid: false,
      error: 'auth_password must be a string',
      field: 'auth_password',
    };
  }
  if (hasHeaderControlChars(input)) {
    return {
      valid: false,
      error: 'Password must not contain CR, LF, or null characters',
      field: 'auth_password',
    };
  }
  if (input.length > MAX_FEED_AUTH_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Password must be ${MAX_FEED_AUTH_PASSWORD_LENGTH} characters or fewer`,
      field: 'auth_password',
    };
  }
  return { valid: true, value: input };
}

export function validateFeedCookieHeader(
  input: unknown,
): FeedAuthValidationResult<string> {
  if (input === undefined || input === null) {
    return { valid: true, value: '' };
  }
  if (typeof input !== 'string') {
    return {
      valid: false,
      error: 'cookie_header must be a string',
      field: 'cookie_header',
    };
  }
  if (hasHeaderControlChars(input)) {
    return {
      valid: false,
      error: 'Cookie header must not contain CR, LF, or null characters',
      field: 'cookie_header',
    };
  }
  const normalized = input.trim();
  if (normalized.length > MAX_FEED_COOKIE_HEADER_LENGTH) {
    return {
      valid: false,
      error: `Cookie header must be ${MAX_FEED_COOKIE_HEADER_LENGTH} characters or fewer`,
      field: 'cookie_header',
    };
  }
  return { valid: true, value: normalized };
}

export function validateFeedUserAgent(
  input: unknown,
): FeedAuthValidationResult<string> {
  if (input === undefined || input === null) {
    return { valid: true, value: '' };
  }
  if (typeof input !== 'string') {
    return {
      valid: false,
      error: 'user_agent must be a string',
      field: 'user_agent',
    };
  }
  if (hasHeaderControlChars(input)) {
    return {
      valid: false,
      error: 'User-Agent must not contain CR, LF, or null characters',
      field: 'user_agent',
    };
  }
  const normalized = input.trim();
  if (normalized.length > MAX_FEED_USER_AGENT_LENGTH) {
    return {
      valid: false,
      error: `User-Agent must be ${MAX_FEED_USER_AGENT_LENGTH} characters or fewer`,
      field: 'user_agent',
    };
  }
  return { valid: true, value: normalized };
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
}): ResolvedFeedOutboundHeaders {
  const authorization = buildBasicAuthorizationHeader(
    input.authUsername,
    input.authPassword,
  );
  const cookie = input.cookieHeader?.trim() || undefined;
  const userAgent = input.userAgent?.trim() || undefined;
  return {
    ...(authorization ? { authorization } : {}),
    ...(cookie ? { cookie } : {}),
    ...(userAgent ? { userAgent } : {}),
    hasSensitiveAuthHeaders: Boolean(authorization || cookie),
  };
}

export function resolveStoredFeedOutboundHeaders(
  row: FeedStoredAuthRow,
  options: { strictSecretRead?: boolean } = {},
): ResolvedFeedOutboundHeaders {
  const authPassword = revealFeedSecret(row.auth_password);
  if (options.strictSecretRead && row.auth_password && !authPassword) {
    throw new Error(
      'Feed Basic Auth password is unreadable. Restore APP_SECRET or replace the password.',
    );
  }
  const cookieHeader = revealFeedSecret(row.cookie_header);
  if (options.strictSecretRead && row.cookie_header && !cookieHeader) {
    throw new Error(
      'Feed Cookie header is unreadable. Restore APP_SECRET or replace the cookie.',
    );
  }
  return resolvePlainFeedOutboundHeaders({
    authUsername: row.auth_username,
    authPassword,
    cookieHeader,
    userAgent: row.user_agent,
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

export function buildPublisherArticleRequestOptions(
  feedRow: FeedStoredAuthRow,
  targetUrl: string,
): PublisherArticleAuthOptions | undefined {
  const resolved = resolveStoredFeedOutboundHeaders(feedRow);
  const feedOrigin = getHttpOrigin(feedRow.url);
  const sameOrigin = Boolean(
    feedOrigin && getHttpOrigin(targetUrl) === feedOrigin,
  );
  const authorization = sameOrigin ? resolved.authorization : undefined;
  const cookie = sameOrigin ? resolved.cookie : undefined;
  const userAgent = resolved.userAgent;

  if (!authorization && !cookie && !userAgent) {
    return undefined;
  }

  return {
    ...(feedOrigin ? { feedOrigin } : {}),
    ...(authorization ? { authorization } : {}),
    ...(cookie ? { cookie } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

export type ValidatedFeedAuthRequestFields = {
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
  explicitUsernameProvided: boolean;
  explicitPasswordProvided: boolean;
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

  return {
    valid: true,
    value: {
      authUsername: usernameValidation.value,
      authPassword: passwordValidation.value,
      cookieHeader: cookieValidation.value,
      userAgent: userAgentValidation.value,
      explicitUsernameProvided: usernameValidation.value.length > 0,
      explicitPasswordProvided: passwordValidation.value.length > 0,
    },
  };
}

export function buildFeedAuthCacheFingerprint(input?: {
  authorization?: string | null;
  cookie?: string | null;
  userAgent?: string | null;
}): string {
  const authorization = input?.authorization?.trim() ?? '';
  const cookie = input?.cookie?.trim() ?? '';
  const userAgent = input?.userAgent?.trim() ?? '';
  if (!authorization && !cookie && !userAgent) {
    return '';
  }
  return crypto
    .createHash('sha256')
    .update(`${authorization}\u0000${cookie}\u0000${userAgent}`, 'utf8')
    .digest('hex');
}

export function redactFeedSecrets<
  T extends {
    auth_password?: unknown;
    cookie_header?: unknown;
  },
>(
  row: T,
): Omit<T, 'auth_password' | 'cookie_header'> & {
  has_auth_password: boolean;
  has_cookie_header: boolean;
} {
  const { auth_password, cookie_header, ...rest } = row;
  return {
    ...rest,
    has_auth_password: Boolean(auth_password),
    has_cookie_header: Boolean(cookie_header),
  };
}
