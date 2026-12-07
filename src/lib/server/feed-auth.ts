import crypto from 'node:crypto';
import {
  protectSecretEnvelope,
  revealSecretEnvelope,
} from '#lib/server/ai/crypto.ts';
import { readPrivateEnv } from '#lib/server/env.ts';

function hasHeaderControlChars(value: string): boolean {
  return (
    value.includes('\r') || value.includes('\n') || value.includes('\u0000')
  );
}

export const MAX_FEED_AUTH_USERNAME_LENGTH = 256;
export const MAX_FEED_AUTH_PASSWORD_LENGTH = 512;
export const MAX_FEED_USER_AGENT_LENGTH = 512;
export const MAX_FEED_COOKIE_HEADER_LENGTH = 4096;

export const UNREADABLE_FEED_PASSWORD_ERROR =
  'Feed Basic Auth password is unreadable. Restore APP_SECRET or replace the password.';
export const UNREADABLE_FEED_COOKIE_ERROR =
  'Feed Cookie header is unreadable. Restore APP_SECRET or replace the cookie.';
export const CREDENTIALS_UNREADABLE_SUSPENDED_REASON = 'credentials_unreadable';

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
  poll_suspended_reason?: string | null;
};

export type FeedSecretReadability = {
  hasAuthPassword: boolean;
  authPasswordUnreadable: boolean;
  hasCookieHeader: boolean;
  cookieHeaderUnreadable: boolean;
  hasAnyStoredSecret: boolean;
  hasUnreadableSecret: boolean;
  unreadableField: 'auth_password' | 'cookie_header' | null;
  unreadableError: string | null;
  authPassword: string;
  cookieHeader: string;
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

export type ResolvedFeedPublisherArticleAuth = {
  options?: PublisherArticleAuthOptions;
  hasSensitiveHeaders: boolean;
  hasStoredCredentials: boolean;
  unreadableError?: string;
  secrets: string[];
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

export function isFeedSecretUnreadable(stored: unknown): boolean {
  if (typeof stored !== 'string' || !stored) return false;
  return revealFeedSecret(stored).length === 0;
}

export function inspectStoredFeedSecrets(
  row:
    | Pick<FeedStoredAuthRow, 'auth_password' | 'cookie_header'>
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

  const hasAnyStoredSecret = Boolean(rawPassword || rawCookie);
  const hasUnreadableSecret = authPasswordUnreadable || cookieHeaderUnreadable;
  const unreadableField = authPasswordUnreadable
    ? 'auth_password'
    : cookieHeaderUnreadable
      ? 'cookie_header'
      : null;
  const unreadableError = authPasswordUnreadable
    ? UNREADABLE_FEED_PASSWORD_ERROR
    : cookieHeaderUnreadable
      ? UNREADABLE_FEED_COOKIE_ERROR
      : null;

  return {
    hasAuthPassword,
    authPasswordUnreadable,
    hasCookieHeader,
    cookieHeaderUnreadable,
    hasAnyStoredSecret,
    hasUnreadableSecret,
    unreadableField,
    unreadableError,
    authPassword,
    cookieHeader,
  };
}

export function hasStoredSensitiveFeedCredentials(
  row:
    | Pick<
        FeedStoredAuthRow,
        'auth_username' | 'auth_password' | 'cookie_header'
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
  return hasUsername || hasPassword || hasCookie;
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
  const inspected = inspectStoredFeedSecrets(row);
  if (options.strictSecretRead && inspected.unreadableError) {
    throw new Error(inspected.unreadableError);
  }
  return resolvePlainFeedOutboundHeaders({
    authUsername: row.auth_username,
    authPassword: inspected.authPassword,
    cookieHeader: inspected.cookieHeader,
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

export function resolveFeedPublisherArticleAuth(
  feedRow: FeedStoredAuthRow,
  targetUrl: string,
  options: {
    trimUsername?: boolean;
    blockAuthRedirect?: boolean;
    strictSecretRead?: boolean;
  } = {},
): ResolvedFeedPublisherArticleAuth {
  const hasStoredCredentials = hasStoredSensitiveFeedCredentials(feedRow);
  const inspected = inspectStoredFeedSecrets(feedRow);
  if (inspected.unreadableError) {
    if (options.strictSecretRead) {
      throw new Error(inspected.unreadableError);
    }
    return {
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      unreadableError: inspected.unreadableError,
      secrets: [],
    };
  }

  const authUsername = options.trimUsername
    ? feedRow.auth_username?.trim() || ''
    : (feedRow.auth_username ?? '');
  const resolved = resolvePlainFeedOutboundHeaders({
    authUsername,
    authPassword: inspected.authPassword,
    cookieHeader: inspected.cookieHeader,
    userAgent: feedRow.user_agent,
  });
  const secrets = [
    inspected.authPassword,
    inspected.cookieHeader.trim(),
  ].filter(Boolean);

  const feedOrigin = getHttpOrigin(feedRow.url);
  const sameOrigin = Boolean(
    feedOrigin && isSameHttpOrigin(targetUrl, feedOrigin),
  );
  const allowCredentials =
    sameOrigin &&
    (!options.blockAuthRedirect ||
      feedRow.poll_suspended_reason !== 'auth_redirect');
  const sameOriginStoredCredentials = sameOrigin && hasStoredCredentials;

  const authorization = allowCredentials ? resolved.authorization : undefined;
  const cookie = allowCredentials ? resolved.cookie : undefined;
  const userAgent = resolved.userAgent;
  const hasSensitiveHeaders = Boolean(
    authorization || cookie || sameOriginStoredCredentials,
  );

  if (!authorization && !cookie && !userAgent) {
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
      ...(userAgent ? { userAgent } : {}),
    },
    hasSensitiveHeaders,
    hasStoredCredentials,
    secrets,
  };
}

export function buildPublisherArticleRequestOptions(
  feedRow: FeedStoredAuthRow,
  targetUrl: string,
): PublisherArticleAuthOptions | undefined {
  return resolveFeedPublisherArticleAuth(feedRow, targetUrl, {
    trimUsername: false,
    blockAuthRedirect: true,
    strictSecretRead: true,
  }).options;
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

  const secrets = Array.from(
    new Set(
      [
        inspected.authPassword,
        inspected.cookieHeader.trim(),
        explicitDraftPassword,
        embeddedDraftPassword,
        explicitDraftCookie,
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

  const userAgent = draft?.hasUserAgent
    ? draft.userAgent?.trim() || ''
    : storedRow?.user_agent?.trim() || '';

  const feedOrigin = getHttpOrigin(effectiveFeedUrl) ?? '';
  const draftAuthorizesOrigin = Boolean(
    explicitDraftPassword ||
    explicitDraftCookie ||
    draft?.hadEmbeddedUrlCredentials ||
    draftUrlCrossedOrigin,
  );
  const allowCredentials =
    Boolean(feedOrigin) &&
    (storedRow?.poll_suspended_reason !== 'auth_redirect' ||
      draftAuthorizesOrigin) &&
    isSameHttpOrigin(targetUrl, feedOrigin);

  const hasEffectiveCredentials = Boolean(
    authUsername || authPassword || cookieHeader,
  );
  const sameOriginCredentialsConfigured =
    Boolean(feedOrigin) &&
    isSameHttpOrigin(targetUrl, feedOrigin) &&
    hasEffectiveCredentials;

  const authorization = allowCredentials
    ? buildBasicAuthorizationHeader(authUsername, authPassword)
    : undefined;
  const cookie = allowCredentials && cookieHeader ? cookieHeader : undefined;
  const hasSensitiveHeaders = Boolean(
    authorization || cookie || sameOriginCredentialsConfigured,
  );

  if (!authorization && !cookie && !userAgent) {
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
  return buildFeedAuthFingerprint(
    `${authorization}\u0000${cookie}\u0000${userAgent}`,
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
  if (!authorization && !cookie) {
    return '';
  }
  return buildFeedAuthFingerprint(`${authorization}\u0000${cookie}`);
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
  auth_password_unreadable: boolean;
  has_cookie_header: boolean;
  cookie_header_unreadable: boolean;
} {
  const { auth_password, cookie_header, ...rest } = row;
  const inspected = inspectStoredFeedSecrets({
    auth_password: typeof auth_password === 'string' ? auth_password : null,
    cookie_header: typeof cookie_header === 'string' ? cookie_header : null,
  });
  return {
    ...rest,
    has_auth_password: inspected.hasAuthPassword,
    auth_password_unreadable: inspected.authPasswordUnreadable,
    has_cookie_header: inspected.hasCookieHeader,
    cookie_header_unreadable: inspected.cookieHeaderUnreadable,
  };
}
