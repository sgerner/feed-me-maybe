import type { RequestHandler } from './$types';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  extractFeedUrlCredentials,
  inspectStoredFeedSecrets,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
  revealFeedCustomHeaders,
  revealFeedSecret,
  UNREADABLE_FEED_COOKIE_ERROR,
  UNREADABLE_FEED_CUSTOM_HEADERS_ERROR,
  UNREADABLE_FEED_PASSWORD_ERROR,
  validateFeedAuthPassword,
  validateFeedAuthRequestFields,
  validateFeedAuthUsername,
  validateNoConflictingAuthorization,
} from '#lib/server/feed-auth.ts';
import {
  discoverAndValidateFeedSource,
  normalizeFeedInputUrl,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import { isSameFeedAuthScope } from '#lib/server/feed-preview.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { isRedditUrl } from '#lib/server/sources/reddit.ts';
import {
  hasWebScrapeSelectorFields,
  parseWebScrapeSelectorsFromMetadata,
  validateWebScrapeSelectors,
  type WebScrapeSelectors,
} from '#lib/server/sources/web-scrape.ts';

type StoredFeedRow = {
  id: string;
  url: string;
  source_type: string | null;
  source_metadata: string | null;
  use_proxy: number;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  custom_headers: string | null;
  user_agent: string | null;
  poll_suspended_reason: string | null;
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const db = getDb();
  const existing = db
    .prepare(
      `SELECT id, url, source_type, source_metadata, use_proxy,
              auth_username, auth_password, cookie_header, custom_headers, user_agent,
              poll_suspended_reason
       FROM feeds
       WHERE id = ?
         AND ${excludeSavedPagesFeedSql(undefined, db)}`,
    )
    .get(params.id) as StoredFeedRow | undefined;

  if (!existing) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  if (body.use_proxy !== undefined && typeof body.use_proxy !== 'boolean') {
    return Response.json(
      { error: 'use_proxy must be a boolean', field: 'use_proxy' },
      { status: 400 },
    );
  }
  if (
    body.confirm_redirect !== undefined &&
    typeof body.confirm_redirect !== 'boolean'
  ) {
    return Response.json(
      { error: 'confirm_redirect must be a boolean' },
      { status: 400 },
    );
  }
  if (
    body.clear_auth_password !== undefined &&
    typeof body.clear_auth_password !== 'boolean'
  ) {
    return Response.json(
      {
        error: 'clear_auth_password must be a boolean',
        field: 'auth_password',
      },
      { status: 400 },
    );
  }
  if (
    body.clear_cookie_header !== undefined &&
    typeof body.clear_cookie_header !== 'boolean'
  ) {
    return Response.json(
      {
        error: 'clear_cookie_header must be a boolean',
        field: 'cookie_header',
      },
      { status: 400 },
    );
  }
  if (
    body.clear_custom_headers !== undefined &&
    typeof body.clear_custom_headers !== 'boolean'
  ) {
    return Response.json(
      {
        error: 'clear_custom_headers must be a boolean',
        field: 'custom_headers',
      },
      { status: 400 },
    );
  }

  const authFieldsValidation = validateFeedAuthRequestFields(body);
  if (!authFieldsValidation.valid) {
    return Response.json(
      {
        error: authFieldsValidation.error,
        field: authFieldsValidation.field,
      },
      { status: 400 },
    );
  }
  const authFields = authFieldsValidation.value;

  const confirmRedirect = body.confirm_redirect === true;
  let targetUrl: string;
  let embeddedUsername = '';
  let embeddedPassword = '';
  let hadEmbeddedUrlCredentials = false;

  if (body.url !== undefined && body.url !== null) {
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
        { status: 400 },
      );
    }
    const extracted = extractFeedUrlCredentials(
      normalizeFeedInputUrl(body.url.trim()),
    );
    hadEmbeddedUrlCredentials = extracted.hadEmbeddedCredentials;
    const urlUserValidation = validateFeedAuthUsername(extracted.username);
    if (!urlUserValidation.valid) {
      return Response.json(
        { error: urlUserValidation.error, field: 'auth_username' },
        { status: 400 },
      );
    }
    const urlPassValidation = validateFeedAuthPassword(extracted.password);
    if (!urlPassValidation.valid) {
      return Response.json(
        { error: urlPassValidation.error, field: 'auth_password' },
        { status: 400 },
      );
    }
    embeddedUsername = urlUserValidation.value;
    embeddedPassword = urlPassValidation.value;
    try {
      targetUrl = normalizeFeedUrl(validatePublicUrl(extracted.cleanUrl).href);
    } catch {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
        { status: 400 },
      );
    }
  } else {
    try {
      targetUrl = normalizeFeedUrl(validatePublicUrl(existing.url).href);
    } catch {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
        { status: 400 },
      );
    }
  }

  const isReddit = isRedditUrl(targetUrl);
  if (
    (existing.source_type === 'reddit' || isReddit) &&
    (existing.source_type !== 'reddit' || !isReddit)
  ) {
    return Response.json(
      { error: 'The new URL must use the same source type', field: 'url' },
      { status: 422 },
    );
  }

  const crossOriginUrlChange =
    !confirmRedirect && !isSameFeedAuthScope(targetUrl, existing.url);

  const clearPasswordRequested =
    body.auth_password === null || body.clear_auth_password === true;
  const clearCookieRequested =
    body.cookie_header === null || body.clear_cookie_header === true;
  const clearCustomHeadersRequested =
    body.custom_headers === null || body.clear_custom_headers === true;

  let effectiveUsername = existing.auth_username ?? '';
  if (body.auth_username === null) {
    effectiveUsername = '';
  } else if (body.auth_username !== undefined) {
    effectiveUsername = authFields.authUsername;
  } else if (embeddedUsername.length > 0 || hadEmbeddedUrlCredentials) {
    effectiveUsername = embeddedUsername;
  } else if (crossOriginUrlChange) {
    effectiveUsername = '';
  }

  let effectivePassword = crossOriginUrlChange
    ? ''
    : revealFeedSecret(existing.auth_password);
  let usesStoredPassword = !crossOriginUrlChange;
  if (
    typeof body.auth_password === 'string' &&
    authFields.authPassword.length > 0
  ) {
    effectivePassword = authFields.authPassword;
    usesStoredPassword = false;
  } else if (clearPasswordRequested) {
    effectivePassword = '';
    usesStoredPassword = false;
  } else if (embeddedPassword.length > 0) {
    effectivePassword = embeddedPassword;
    usesStoredPassword = false;
  }

  let effectiveCookie = crossOriginUrlChange
    ? ''
    : revealFeedSecret(existing.cookie_header);
  let usesStoredCookie = !crossOriginUrlChange;
  if (
    typeof body.cookie_header === 'string' &&
    authFields.cookieHeader.length > 0
  ) {
    effectiveCookie = authFields.cookieHeader;
    usesStoredCookie = false;
  } else if (clearCookieRequested) {
    effectiveCookie = '';
    usesStoredCookie = false;
  }

  let effectiveCustomHeaders: Record<string, string> = crossOriginUrlChange
    ? {}
    : (revealFeedCustomHeaders(existing.custom_headers) ?? {});
  let usesStoredCustomHeaders = !crossOriginUrlChange;
  if (
    typeof body.custom_headers === 'string' &&
    Object.keys(authFields.customHeaders).length > 0
  ) {
    effectiveCustomHeaders = authFields.customHeaders;
    usesStoredCustomHeaders = false;
  } else if (clearCustomHeadersRequested) {
    effectiveCustomHeaders = {};
    usesStoredCustomHeaders = false;
  }

  const existingSecrets = inspectStoredFeedSecrets(existing);
  if (usesStoredPassword && existingSecrets.authPasswordUnreadable) {
    return Response.json(
      { error: UNREADABLE_FEED_PASSWORD_ERROR, field: 'auth_password' },
      { status: 422 },
    );
  }
  if (usesStoredCookie && existingSecrets.cookieHeaderUnreadable) {
    return Response.json(
      { error: UNREADABLE_FEED_COOKIE_ERROR, field: 'cookie_header' },
      { status: 422 },
    );
  }
  if (usesStoredCustomHeaders && existingSecrets.customHeadersUnreadable) {
    return Response.json(
      {
        error: UNREADABLE_FEED_CUSTOM_HEADERS_ERROR,
        field: 'custom_headers',
      },
      { status: 422 },
    );
  }

  const authConflictValidation = validateNoConflictingAuthorization({
    authUsername: effectiveUsername,
    authPassword: effectivePassword,
    customHeaders: effectiveCustomHeaders,
  });
  if (!authConflictValidation.valid) {
    return Response.json(
      {
        error: authConflictValidation.error,
        field: authConflictValidation.field,
      },
      { status: 400 },
    );
  }

  const effectiveUserAgent =
    body.user_agent !== undefined
      ? authFields.userAgent
      : (existing.user_agent ?? '');

  const outboundHeaders = resolvePlainFeedOutboundHeaders({
    authUsername: effectiveUsername,
    authPassword: effectivePassword,
    cookieHeader: effectiveCookie,
    customHeaders: effectiveCustomHeaders,
    userAgent: effectiveUserAgent,
  });

  const rawProxyBaseUrl = getConfiguredProxyBaseUrl();
  const requestedUseProxy =
    typeof body.use_proxy === 'boolean'
      ? body.use_proxy
      : Boolean(existing.use_proxy);
  const hasTargetStoredCiphertext =
    !crossOriginUrlChange &&
    ((Boolean(existing.auth_password) && !clearPasswordRequested) ||
      (Boolean(existing.cookie_header) && !clearCookieRequested) ||
      (Boolean(existing.custom_headers) && !clearCustomHeadersRequested));
  const blockProxyForStoredCredentials =
    outboundHeaders.hasSensitiveAuthHeaders || hasTargetStoredCiphertext;
  const proxyBaseUrl = blockProxyForStoredCredentials
    ? undefined
    : rawProxyBaseUrl;
  const effectiveRequestedUseProxy =
    requestedUseProxy && !blockProxyForStoredCredentials;
  const proxyBypassedForAuth = Boolean(
    requestedUseProxy && blockProxyForStoredCredentials,
  );

  const isWebScrape = existing.source_type === 'web_scrape';
  let webScrapeSelectors: WebScrapeSelectors | undefined;
  if (isWebScrape) {
    const existingSelectors = parseWebScrapeSelectorsFromMetadata(
      existing.source_metadata,
    );
    const selectorValidation = validateWebScrapeSelectors(
      hasWebScrapeSelectorFields(body) ? body : {},
      existingSelectors,
    );
    if (!selectorValidation.valid) {
      return Response.json(
        {
          error: selectorValidation.error,
          field: selectorValidation.field,
        },
        { status: 400 },
      );
    }
    webScrapeSelectors = selectorValidation.selectors;
  }

  const discovered = await discoverAndValidateFeedSource({
    url: targetUrl,
    ...(isWebScrape
      ? { sourceType: 'web_scrape' as const, webScrapeSelectors }
      : {}),
    proxyBaseUrl,
    requestedUseProxy: effectiveRequestedUseProxy,
    allowProxyFallback: false,
    discover: isWebScrape ? false : targetUrl !== existing.url,
    authorizeCrossOriginRedirect: confirmRedirect,
    ...(outboundHeaders.authorization
      ? { authorization: outboundHeaders.authorization }
      : {}),
    ...(outboundHeaders.cookie ? { cookie: outboundHeaders.cookie } : {}),
    ...(outboundHeaders.customHeaders
      ? { customHeaders: outboundHeaders.customHeaders }
      : {}),
    ...(outboundHeaders.userAgent
      ? { userAgent: outboundHeaders.userAgent }
      : {}),
  });

  const secretValues = [
    effectivePassword,
    effectiveCookie.trim(),
    ...Object.values(effectiveCustomHeaders).map((value) => value.trim()),
  ].filter(Boolean);

  if (!discovered.ok) {
    const safeError = redactSecrets(
      redactUrlCredentials(discovered.error),
      secretValues,
    );
    return Response.json(
      {
        ok: false,
        error: safeError,
        httpStatus: discovered.fetchResult.httpStatus ?? null,
        usedProxy: discovered.useProxy,
        proxyBypassedForAuth,
      },
      { status: 422 },
    );
  }

  const resolvedTitle = redactSecrets(
    redactUrlCredentials(
      coerceText(discovered.fetchResult.title) ||
        coerceText(discovered.defaultTitle),
    ),
    secretValues,
  );

  return Response.json(
    {
      ok: true,
      httpStatus: discovered.fetchResult.httpStatus ?? 200,
      format: discovered.format,
      itemCount: discovered.fetchResult.items.length,
      title: resolvedTitle,
      usedProxy: discovered.useProxy,
      proxyBypassedForAuth,
    },
    { status: 200 },
  );
};
