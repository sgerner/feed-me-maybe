import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { normalizePublicBlogrollUrl } from '#lib/server/feed/fetcher.ts';
import {
  extractFeedUrlCredentials,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
  validateFeedAuthPassword,
  validateFeedAuthRequestFields,
  validateFeedAuthUsername,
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
  const outboundHeaders = resolvePlainFeedOutboundHeaders({
    authUsername: effectiveUsername,
    authPassword: effectivePassword,
    cookieHeader: authFields.cookieHeader,
    userAgent: authFields.userAgent,
  });

  if (body.use_proxy !== undefined && typeof body.use_proxy !== 'boolean') {
    return Response.json(
      { error: 'use_proxy must be a boolean', field: 'use_proxy' },
      { status: 400 },
    );
  }

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  const requestedUseProxy =
    body.use_proxy === true && !outboundHeaders.hasSensitiveAuthHeaders;
  const discovered = await discoverAndValidateFeedSource({
    url,
    proxyBaseUrl,
    requestedUseProxy,
    ...(outboundHeaders.authorization
      ? { authorization: outboundHeaders.authorization }
      : {}),
    ...(outboundHeaders.cookie ? { cookie: outboundHeaders.cookie } : {}),
    ...(outboundHeaders.userAgent
      ? { userAgent: outboundHeaders.userAgent }
      : {}),
  });

  if (!discovered.ok) {
    return Response.json(
      {
        error: redactUrlCredentials(discovered.error),
        field: 'url',
        ...(discovered.fetchResult.httpStatus !== undefined
          ? { httpStatus: discovered.fetchResult.httpStatus }
          : {}),
      },
      { status: 422 },
    );
  }

  const nowMs = Date.now();
  cacheDiscoveredFeedPreview({
    requestedUrl: url,
    discovered,
    proxyBaseUrl,
    outboundHeaders,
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
