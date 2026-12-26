import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { normalizePublicBlogrollUrl } from '#lib/server/feed/fetcher.ts';
import {
  buildFeedAuthCacheFingerprint,
  extractFeedUrlCredentials,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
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
import {
  buildFeedPreviewCandidates,
  cacheDiscoveredFeedPreview,
} from '#lib/server/feed-preview.ts';
import {
  buildWebScrapeCacheFingerprint,
  validateWebScrapeSelectors,
  type WebScrapeSelectors,
} from '#lib/server/sources/web-scrape.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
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

  const requestedUrl = body.url;
  if (typeof requestedUrl !== 'string' || !requestedUrl.trim()) {
    return Response.json(
      { error: 'Feed URL is required', field: 'url' },
      { status: 400 },
    );
  }

  const extractedUrl = extractFeedUrlCredentials(
    normalizeFeedInputUrl(requestedUrl),
  );
  let url: string;
  try {
    url = normalizeFeedUrl(validatePublicUrl(extractedUrl.cleanUrl).href);
  } catch {
    return Response.json(
      { error: 'Only public http/https feed URLs are supported', field: 'url' },
      { status: 400 },
    );
  }

  const urlUsernameValidation = validateFeedAuthUsername(extractedUrl.username);
  if (!urlUsernameValidation.valid) {
    return Response.json(
      { error: urlUsernameValidation.error, field: 'auth_username' },
      { status: 400 },
    );
  }
  const urlPasswordValidation = validateFeedAuthPassword(extractedUrl.password);
  if (!urlPasswordValidation.valid) {
    return Response.json(
      { error: urlPasswordValidation.error, field: 'auth_password' },
      { status: 400 },
    );
  }

  const effectiveUsername = authFields.explicitUsernameProvided
    ? authFields.authUsername
    : urlUsernameValidation.value;
  const effectivePassword = authFields.explicitPasswordProvided
    ? authFields.authPassword
    : urlPasswordValidation.value;
  const conflictValidation = validateNoConflictingAuthorization({
    authUsername: effectiveUsername,
    authPassword: effectivePassword,
    customHeaders: authFields.customHeaders,
  });
  if (!conflictValidation.valid) {
    return Response.json(
      { error: conflictValidation.error, field: conflictValidation.field },
      { status: 400 },
    );
  }
  const outboundHeaders = resolvePlainFeedOutboundHeaders({
    authUsername: effectiveUsername,
    authPassword: effectivePassword,
    cookieHeader: authFields.cookieHeader,
    customHeaders: authFields.customHeaders,
    userAgent: authFields.userAgent,
  });

  if (body.use_proxy !== undefined && typeof body.use_proxy !== 'boolean') {
    return Response.json(
      { error: 'use_proxy must be a boolean', field: 'use_proxy' },
      { status: 400 },
    );
  }

  let requestedSourceType: 'web_scrape' | undefined;
  let webScrapeSelectors: WebScrapeSelectors | undefined;
  if (
    body.source_type !== undefined &&
    body.source_type !== null &&
    body.source_type !== ''
  ) {
    if (body.source_type !== 'web_scrape') {
      return Response.json(
        { error: 'Invalid source_type', field: 'source_type' },
        { status: 400 },
      );
    }
    requestedSourceType = 'web_scrape';
    const selectorValidation = validateWebScrapeSelectors(body);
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

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  const requestedUseProxy =
    body.use_proxy === true && !outboundHeaders.hasSensitiveAuthHeaders;
  const discovered = await discoverAndValidateFeedSource({
    url,
    ...(requestedSourceType
      ? { sourceType: requestedSourceType, webScrapeSelectors }
      : {}),
    proxyBaseUrl,
    requestedUseProxy,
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

  if (!discovered.ok) {
    return Response.json(
      {
        error: redactUrlCredentials(discovered.error),
        field: discovered.errorField ?? 'url',
        ...(discovered.fetchResult.httpStatus !== undefined
          ? { httpStatus: discovered.fetchResult.httpStatus }
          : {}),
      },
      { status: 422 },
    );
  }

  const nowMs = Date.now();
  const webScrapeCacheFingerprint =
    requestedSourceType === 'web_scrape' && webScrapeSelectors
      ? `${buildFeedAuthCacheFingerprint(outboundHeaders)}::web_scrape:${buildWebScrapeCacheFingerprint(webScrapeSelectors)}`
      : undefined;
  cacheDiscoveredFeedPreview({
    requestedUrl: url,
    discovered,
    proxyBaseUrl,
    outboundHeaders,
    ...(webScrapeCacheFingerprint !== undefined
      ? { authFingerprint: webScrapeCacheFingerprint }
      : {}),
    nowMs,
  });

  const candidates = buildFeedPreviewCandidates(discovered, {
    db: getDb(),
    nowMs,
  });
  const blogrollUrl =
    (discovered.blogrollUrl
      ? normalizePublicBlogrollUrl(discovered.blogrollUrl)
      : undefined) ??
    candidates.find((candidate) => candidate.blogrollUrl)?.blogrollUrl;

  return Response.json(
    {
      requestedUrl: url,
      sourceType: discovered.sourceType,
      ...(blogrollUrl ? { blogrollUrl } : {}),
      candidates,
    },
    { status: 200 },
  );
};
