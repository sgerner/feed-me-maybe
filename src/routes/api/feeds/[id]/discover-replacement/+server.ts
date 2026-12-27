import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  extractFeedUrlCredentials,
  getHttpOrigin,
  hasStoredSensitiveFeedCredentials,
  inspectStoredFeedSecrets,
  isSameHttpOrigin,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
  type ResolvedFeedOutboundHeaders,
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
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { isRedditUrl, normalizeRedditUrl } from '#lib/server/sources/reddit.ts';

type StoredFeedDiscoveryRow = {
  id: string;
  url: string;
  site_url: string | null;
  source_type: string;
  use_proxy: number;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  custom_headers: string | null;
  user_agent: string | null;
};

function tryNormalizePublicDiscoveryUrl(
  rawUrl: string | null | undefined,
): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  const cleanUrl = extractFeedUrlCredentials(
    normalizeFeedInputUrl(rawUrl),
  ).cleanUrl;
  try {
    return normalizeFeedUrl(validatePublicUrl(cleanUrl).href);
  } catch {
    return null;
  }
}

function resolveReplacementDiscoveryUrl(
  existing: Pick<StoredFeedDiscoveryRow, 'site_url' | 'url'>,
): string | null {
  const fromSiteUrl = tryNormalizePublicDiscoveryUrl(existing.site_url);
  if (fromSiteUrl) {
    return fromSiteUrl;
  }
  const fallbackOrigin = getHttpOrigin(existing.url);
  return tryNormalizePublicDiscoveryUrl(fallbackOrigin);
}

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const existing = db
    .prepare(
      `SELECT id, url, site_url, source_type, use_proxy,
              auth_username, auth_password, cookie_header, custom_headers, user_agent
       FROM feeds
       WHERE id = ?
         AND ${excludeSavedPagesFeedSql(undefined, db)}`,
    )
    .get(params.id) as StoredFeedDiscoveryRow | undefined;

  if (!existing) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  if (existing.source_type === 'web_scrape') {
    return Response.json(
      {
        error:
          'Replacement feed discovery is not supported for web scrape feeds.',
      },
      { status: 400 },
    );
  }

  const discoveryUrl = resolveReplacementDiscoveryUrl(existing);
  if (!discoveryUrl) {
    return Response.json(
      {
        error:
          'Could not determine a valid public site URL to probe for replacement feeds.',
      },
      { status: 422 },
    );
  }

  const sameOriginAsStoredFeed = isSameHttpOrigin(discoveryUrl, existing.url);
  let outboundHeaders: ResolvedFeedOutboundHeaders;
  if (sameOriginAsStoredFeed) {
    const inspected = inspectStoredFeedSecrets(existing);
    if (inspected.unreadableError) {
      return Response.json(
        {
          error: inspected.unreadableError,
          field: inspected.unreadableField,
        },
        { status: 422 },
      );
    }
    outboundHeaders = resolvePlainFeedOutboundHeaders({
      authUsername: existing.auth_username,
      authPassword: inspected.authPassword,
      cookieHeader: inspected.cookieHeader,
      userAgent: existing.user_agent,
      customHeaders: inspected.customHeaders,
    });
  } else {
    outboundHeaders = resolvePlainFeedOutboundHeaders({
      userAgent: existing.user_agent,
    });
  }

  const blockProxyForAuth =
    sameOriginAsStoredFeed &&
    (outboundHeaders.hasSensitiveAuthHeaders ||
      hasStoredSensitiveFeedCredentials(existing));
  const rawProxyBaseUrl = getConfiguredProxyBaseUrl();
  const proxyBaseUrl = blockProxyForAuth ? undefined : rawProxyBaseUrl;
  const requestedUseProxy = Boolean(existing.use_proxy) && !blockProxyForAuth;
  const allowProxyFallback = !blockProxyForAuth;

  const discovered = await discoverAndValidateFeedSource({
    url: discoveryUrl,
    proxyBaseUrl,
    requestedUseProxy,
    allowProxyFallback,
    discover: true,
    discoverFallbackIcon: false,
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
        discoveryUrl,
        ...(discovered.fetchResult.httpStatus !== undefined
          ? { httpStatus: discovered.fetchResult.httpStatus }
          : {}),
      },
      { status: 422 },
    );
  }

  const nowMs = Date.now();
  cacheDiscoveredFeedPreview({
    requestedUrl: discoveryUrl,
    discovered,
    proxyBaseUrl,
    outboundHeaders,
    nowMs,
  });

  const rawCandidates = buildFeedPreviewCandidates(discovered, {
    db,
    nowMs,
    excludeFeedId: params.id,
  });

  const normalizedCurrentUrl = normalizeFeedUrl(
    redactUrlCredentials(existing.url),
  );
  const normalizedCurrentRedditUrl = isRedditUrl(normalizedCurrentUrl)
    ? normalizeRedditUrl(normalizedCurrentUrl).normalizedUrl
    : null;

  const candidates = rawCandidates.filter((candidate) => {
    const normalizedCandidateUrl = normalizeFeedUrl(
      redactUrlCredentials(candidate.url),
    );
    if (normalizedCandidateUrl === normalizedCurrentUrl) {
      return false;
    }
    if (
      normalizedCurrentRedditUrl &&
      isRedditUrl(normalizedCandidateUrl) &&
      normalizeRedditUrl(normalizedCandidateUrl).normalizedUrl ===
        normalizedCurrentRedditUrl
    ) {
      return false;
    }
    return true;
  });

  return Response.json(
    {
      discoveryUrl,
      sourceType: discovered.sourceType,
      candidates,
    },
    { status: 200 },
  );
};
