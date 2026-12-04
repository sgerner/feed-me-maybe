import type { RequestHandler } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import { getDb } from '#lib/server/db/index.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { isRedditUrl, normalizeRedditUrl } from '#lib/server/sources/reddit.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { validateCssSelector } from '#lib/server/archive.ts';
import {
  buildFeedAuthCacheFingerprint,
  extractFeedUrlCredentials,
  getHttpOrigin,
  protectFeedSecret,
  redactFeedSecrets,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
  validateFeedAuthPassword,
  validateFeedAuthRequestFields,
  validateFeedAuthUsername,
  type FeedAuthField,
  type ResolvedFeedOutboundHeaders,
  type ValidatedFeedAuthRequestFields,
} from '#lib/server/feed-auth.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import {
  discoverAndValidateFeedSource,
  getAllFeedHealth,
  isGenericFeedFormatLabel,
  normalizeFeedInputUrl,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import {
  cacheDiscoveredFeedPreview,
  deleteCachedFeedPreview,
  findExistingSubscribedFeedId,
  getCachedFeedPreview,
  isSameFeedAuthScope,
  type CachedPreviewStream,
} from '#lib/server/feed-preview.ts';
import type { FetchResult } from '#lib/server/feed/fetcher.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import crypto from 'node:crypto';

const MAX_MULTI_SUBSCRIBE_URLS = 20;

type CandidateAuthContext = {
  cleanUrl: string;
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
  outboundHeaders: ResolvedFeedOutboundHeaders;
  authFingerprint: string;
};

type ResolvedStreamToPersist = {
  requestedUrl: string;
  sourceType: 'reddit' | 'rss';
  normalizedUrl: string;
  redirectedFromUrl: string | null;
  sourceMetadata: string;
  useProxy: boolean;
  hasStreamTitle?: boolean;
  fetchResult: FetchResult;
  defaultTitle: string;
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
  authFingerprint: string;
};

function resolveCandidateAuthContext(
  rawUrl: string,
  authFields: ValidatedFeedAuthRequestFields,
  originScopeUrl: string | null,
):
  | { valid: true; context: CandidateAuthContext }
  | { valid: false; error: string; field: FeedAuthField | 'url' } {
  const extracted = extractFeedUrlCredentials(normalizeFeedInputUrl(rawUrl));
  let cleanUrl: string;
  try {
    cleanUrl = normalizeFeedUrl(validatePublicUrl(extracted.cleanUrl).href);
  } catch {
    return {
      valid: false,
      error: 'Only public http/https feed URLs are supported',
      field: 'url',
    };
  }

  const urlUsernameValidation = validateFeedAuthUsername(extracted.username);
  if (!urlUsernameValidation.valid) {
    return {
      valid: false,
      error: urlUsernameValidation.error,
      field: 'auth_username',
    };
  }
  const urlPasswordValidation = validateFeedAuthPassword(extracted.password);
  if (!urlPasswordValidation.valid) {
    return {
      valid: false,
      error: urlPasswordValidation.error,
      field: 'auth_password',
    };
  }

  const allowTopLevelSensitive =
    !originScopeUrl || isSameFeedAuthScope(cleanUrl, originScopeUrl);
  const authUsername =
    allowTopLevelSensitive && authFields.explicitUsernameProvided
      ? authFields.authUsername
      : urlUsernameValidation.value ||
        (allowTopLevelSensitive ? authFields.authUsername : '');
  const authPassword =
    allowTopLevelSensitive && authFields.explicitPasswordProvided
      ? authFields.authPassword
      : urlPasswordValidation.value ||
        (allowTopLevelSensitive ? authFields.authPassword : '');
  const cookieHeader = allowTopLevelSensitive ? authFields.cookieHeader : '';
  const userAgent = authFields.userAgent;

  const outboundHeaders = resolvePlainFeedOutboundHeaders({
    authUsername,
    authPassword,
    cookieHeader,
    userAgent,
  });

  return {
    valid: true,
    context: {
      cleanUrl,
      authUsername,
      authPassword,
      cookieHeader,
      userAgent,
      outboundHeaders,
      authFingerprint: buildFeedAuthCacheFingerprint(outboundHeaders),
    },
  };
}

function scopePersistedStreamCredentials(
  context: CandidateAuthContext,
  resolvedNormalizedUrl: string,
): {
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
} {
  const sameOrigin = isSameFeedAuthScope(
    resolvedNormalizedUrl,
    context.cleanUrl,
  );
  return {
    authUsername: sameOrigin ? context.authUsername : '',
    authPassword: sameOrigin ? context.authPassword : '',
    cookieHeader: sameOrigin ? context.cookieHeader : '',
    userAgent: context.userAgent,
  };
}

function toPersistableStream(
  context: CandidateAuthContext,
  cached: CachedPreviewStream,
): ResolvedStreamToPersist {
  const scopedAuth = scopePersistedStreamCredentials(
    context,
    cached.normalizedUrl,
  );
  const redirectedFromUrl =
    cached.redirectedFromUrl !== undefined
      ? cached.redirectedFromUrl
      : cached.sourceType === 'rss' && cached.normalizedUrl !== context.cleanUrl
        ? context.cleanUrl
        : null;
  return {
    requestedUrl: context.cleanUrl,
    sourceType: cached.sourceType,
    normalizedUrl: cached.normalizedUrl,
    redirectedFromUrl,
    sourceMetadata: cached.sourceMetadata,
    useProxy: cached.useProxy,
    hasStreamTitle: Boolean(cached.hasStreamTitle),
    fetchResult: cached.fetchResult,
    defaultTitle: cached.defaultTitle,
    authFingerprint: context.authFingerprint,
    ...scopedAuth,
  };
}

function resolveFallbackStreamTitle(input: {
  candidateTitle: string;
  normalizedUrl: string;
  fetchTitle: unknown;
  discoveredDefaultTitle: string;
  discoveredHasStreamTitle: boolean;
}): { defaultTitle: string; hasStreamTitle: boolean } {
  const coercedFetchTitle = coerceText(input.fetchTitle);
  if (
    input.candidateTitle &&
    !isGenericFeedFormatLabel(input.candidateTitle) &&
    input.candidateTitle !== input.normalizedUrl
  ) {
    return {
      defaultTitle: input.candidateTitle,
      hasStreamTitle:
        input.candidateTitle !== coercedFetchTitle ||
        input.discoveredHasStreamTitle,
    };
  }
  return {
    defaultTitle: input.discoveredHasStreamTitle
      ? coerceText(input.discoveredDefaultTitle)
      : coercedFetchTitle || coerceText(input.discoveredDefaultTitle),
    hasStreamTitle: input.discoveredHasStreamTitle,
  };
}

function persistFeedStream(input: {
  db: ReturnType<typeof getDb>;
  id: string;
  stream: ResolvedStreamToPersist;
  requestedTitle: string;
  category: string;
  fetchFullText: boolean;
  cssSelector: string;
  removeSelector: string;
  nowMs: number;
}): void {
  const {
    db,
    id,
    stream,
    requestedTitle,
    category,
    fetchFullText,
    cssSelector,
    removeSelector,
    nowMs,
  } = input;
  const hasStreamTitle = Boolean(stream.hasStreamTitle);
  const resolvedTitle =
    requestedTitle ||
    (hasStreamTitle
      ? coerceText(stream.defaultTitle) || coerceText(stream.fetchResult.title)
      : coerceText(stream.fetchResult.title) ||
        coerceText(stream.defaultTitle));
  const isCustomTitle = Boolean(requestedTitle) || hasStreamTitle;
  const feedDescription = coerceText(stream.fetchResult.description);
  const encryptedPassword = stream.authPassword
    ? protectFeedSecret(stream.authPassword)
    : '';
  const encryptedCookie = stream.cookieHeader
    ? protectFeedSecret(stream.cookieHeader)
    : '';

  db.transaction(() => {
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, custom_title, description, site_url, icon_url,
        category, source_type, source_metadata, use_proxy,
        fetch_full_text, css_selector, remove_selector, redirected_from_url, last_http_status,
        auth_username, auth_password, cookie_header, user_agent,
        etag, last_modified_header, last_fetch_status, last_fetch_at,
        poll_interval_mins, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'success', ?, NULL, ?, ?)`,
    ).run(
      id,
      stream.normalizedUrl,
      coerceText(resolvedTitle),
      isCustomTitle ? 1 : 0,
      feedDescription,
      redactUrlCredentials(stream.fetchResult.link || ''),
      redactUrlCredentials(stream.fetchResult.imageUrl || ''),
      category || '',
      stream.sourceType,
      stream.sourceMetadata,
      stream.useProxy ? 1 : 0,
      fetchFullText ? 1 : 0,
      cssSelector,
      removeSelector,
      stream.redirectedFromUrl
        ? redactUrlCredentials(stream.redirectedFromUrl)
        : null,
      stream.fetchResult.httpStatus ?? null,
      stream.authUsername,
      encryptedPassword,
      encryptedCookie,
      stream.userAgent,
      stream.fetchResult.etag || null,
      stream.fetchResult.lastModified || null,
      nowMs,
      nowMs,
      nowMs,
    );
  }).immediate();

  commitFetchedFeedResult({
    feedId: id,
    fetchResult: stream.fetchResult,
    startedAt: nowMs,
    customTitle: isCustomTitle,
    fetchCountSinceChange: 0,
  });
}

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT f.id, f.url, f.title, f.description, f.site_url, f.category,
              f.icon_url, f.enabled, f.use_proxy, f.fetch_full_text, f.css_selector, f.remove_selector,
              f.auth_username, f.user_agent,
              CASE WHEN f.auth_password IS NOT NULL AND f.auth_password != '' THEN 1 ELSE 0 END AS has_auth_password,
              CASE WHEN f.cookie_header IS NOT NULL AND f.cookie_header != '' THEN 1 ELSE 0 END AS has_cookie_header,
              f.error_count, f.poll_suspended_reason, f.last_http_status, f.redirected_from_url, f.last_fetch_status, f.last_fetch_at, f.last_error,
              f.source_type, f.source_metadata, f.created_at, f.updated_at,
              COUNT(CASE WHEN COALESCE(a.read, 0) = 0 AND COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) AS unread_count,
              COUNT(CASE WHEN COALESCE(a.saved, 0) = 1 THEN 1 END) AS saved_count,
              COUNT(CASE WHEN COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) AS visible_count,
              COUNT(a.id) AS article_count,
              MAX(a.published_at) AS last_published_at
       FROM feeds f
       LEFT JOIN articles a ON a.feed_id = f.id
       GROUP BY f.id
       ORDER BY f.title ASC`,
    )
    .all() as Array<{
    id: string;
    enabled: number;
    has_auth_password: number;
    has_cookie_header: number;
    unread_count: number;
    saved_count: number;
    visible_count: number;
    article_count: number;
    [key: string]: unknown;
  }>;

  const healthByFeed = new Map(
    getAllFeedHealth().map((health) => [health.feedId, health]),
  );
  const totalUnread = rows.reduce(
    (sum, feed) => (feed.enabled ? sum + Number(feed.unread_count || 0) : sum),
    0,
  );

  return Response.json({
    feeds: rows.map((feed) => ({
      ...feed,
      has_auth_password: Boolean(feed.has_auth_password),
      has_cookie_header: Boolean(feed.has_cookie_header),
      health: healthByFeed.get(feed.id) ?? null,
    })),
    totalUnread,
  });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const category =
    typeof body.category === 'string' ? normalizeCategory(body.category) : '';
  const requestedTitle =
    typeof body.title === 'string' ? body.title.trim() : '';
  const discover = body.discover !== false;
  const candidateTitle =
    typeof body.candidateTitle === 'string' ? body.candidateTitle.trim() : '';
  const candidateTitlesByUrl = new Map<string, string>();
  if (
    body.candidateTitles &&
    typeof body.candidateTitles === 'object' &&
    !Array.isArray(body.candidateTitles)
  ) {
    for (const [rawKey, rawVal] of Object.entries(
      body.candidateTitles as Record<string, unknown>,
    )) {
      if (typeof rawVal !== 'string' || !rawVal.trim()) continue;
      try {
        const cleanCandidateKey = extractFeedUrlCredentials(
          normalizeFeedInputUrl(rawKey),
        ).cleanUrl;
        candidateTitlesByUrl.set(
          normalizeFeedUrl(validatePublicUrl(cleanCandidateKey).href),
          rawVal.trim(),
        );
      } catch {
        // Ignore invalid keys in optional title map
      }
    }
  }

  let fetchFullText = false;
  if (body.fetch_full_text !== undefined) {
    if (typeof body.fetch_full_text !== 'boolean') {
      return Response.json(
        {
          error: 'fetch_full_text must be a boolean',
          field: 'fetch_full_text',
        },
        { status: 400 },
      );
    }
    fetchFullText = body.fetch_full_text;
  }

  let cssSelector = '';
  if (body.css_selector !== undefined && body.css_selector !== null) {
    if (typeof body.css_selector !== 'string') {
      return Response.json(
        { error: 'css_selector must be a string', field: 'css_selector' },
        { status: 400 },
      );
    }
    const selectorValidation = validateCssSelector(body.css_selector);
    if (!selectorValidation.valid) {
      return Response.json(
        { error: selectorValidation.error, field: 'css_selector' },
        { status: 400 },
      );
    }
    cssSelector = selectorValidation.normalized;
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

  let originScopeUrl: string | null = null;
  if (body.origin_url !== undefined && body.origin_url !== null) {
    if (typeof body.origin_url !== 'string') {
      return Response.json(
        { error: 'origin_url must be a string', field: 'url' },
        { status: 400 },
      );
    }
    if (body.origin_url.trim()) {
      const cleanOrigin = extractFeedUrlCredentials(
        normalizeFeedInputUrl(body.origin_url),
      ).cleanUrl;
      if (!getHttpOrigin(cleanOrigin)) {
        return Response.json(
          {
            error: 'Only public http/https feed URLs are supported',
            field: 'url',
          },
          { status: 400 },
        );
      }
      originScopeUrl = cleanOrigin;
    }
  }
  let removeSelector = '';
  if (body.remove_selector !== undefined && body.remove_selector !== null) {
    if (typeof body.remove_selector !== 'string') {
      return Response.json(
        { error: 'remove_selector must be a string', field: 'remove_selector' },
        { status: 400 },
      );
    }
    const removeValidation = validateCssSelector(body.remove_selector);
    if (!removeValidation.valid) {
      return Response.json(
        { error: removeValidation.error, field: 'remove_selector' },
        { status: 400 },
      );
    }
    removeSelector = removeValidation.normalized;
  }

  const db = getDb();
  const nowMs = Date.now();
  const proxyBaseUrl = getConfiguredProxyBaseUrl();

  if (body.urls !== undefined) {
    if (!Array.isArray(body.urls) || body.urls.length === 0) {
      return Response.json(
        { error: 'At least one feed URL is required', field: 'url' },
        { status: 400 },
      );
    }
    if (body.urls.length > MAX_MULTI_SUBSCRIBE_URLS) {
      return Response.json(
        {
          error: `Cannot subscribe to more than ${MAX_MULTI_SUBSCRIBE_URLS} feeds at once`,
          field: 'url',
        },
        { status: 400 },
      );
    }

    const dedupedContexts: CandidateAuthContext[] = [];
    const seenRequestedKeys = new Set<string>();
    for (const rawEntry of body.urls) {
      if (typeof rawEntry !== 'string' || !rawEntry.trim()) {
        return Response.json(
          { error: 'Feed URL is required', field: 'url' },
          { status: 400 },
        );
      }
      const resolvedContext = resolveCandidateAuthContext(
        rawEntry,
        authFields,
        originScopeUrl,
      );
      if (!resolvedContext.valid) {
        return Response.json(
          { error: resolvedContext.error, field: resolvedContext.field },
          { status: 400 },
        );
      }

      const candidateUrl = resolvedContext.context.cleanUrl;
      const dedupeKey = isRedditUrl(candidateUrl)
        ? normalizeRedditUrl(candidateUrl).normalizedUrl
        : candidateUrl;
      if (!seenRequestedKeys.has(dedupeKey)) {
        seenRequestedKeys.add(dedupeKey);
        dedupedContexts.push(resolvedContext.context);
      }
    }

    for (const candidateContext of dedupedContexts) {
      if (findExistingSubscribedFeedId(candidateContext.cleanUrl, db)) {
        return Response.json(
          { error: 'Feed URL already exists', field: 'url' },
          { status: 409 },
        );
      }
    }

    const resolvedStreams: ResolvedStreamToPersist[] = [];
    const seenCanonicalUrls = new Set<string>();
    for (const candidateContext of dedupedContexts) {
      const candidateUrl = candidateContext.cleanUrl;
      const cached = getCachedFeedPreview(
        candidateUrl,
        proxyBaseUrl,
        nowMs,
        candidateContext.authFingerprint,
      );
      const canReuseCached =
        cached !== null && (!cached.useProxy || cached.autoEnabledProxy);
      let resolved: ResolvedStreamToPersist;

      if (canReuseCached && cached) {
        resolved = toPersistableStream(candidateContext, cached);
      } else {
        const discovered = await discoverAndValidateFeedSource({
          url: candidateUrl,
          proxyBaseUrl,
          discover,
          ...(candidateContext.outboundHeaders.authorization
            ? { authorization: candidateContext.outboundHeaders.authorization }
            : {}),
          ...(candidateContext.outboundHeaders.cookie
            ? { cookie: candidateContext.outboundHeaders.cookie }
            : {}),
          ...(candidateContext.outboundHeaders.userAgent
            ? { userAgent: candidateContext.outboundHeaders.userAgent }
            : {}),
        });
        if (!discovered.ok) {
          if (discovered.sourceType === 'reddit') {
            recordAppError({
              source: 'api.feeds.create',
              error: new Error(discovered.error || 'Reddit validation failed'),
              details: {
                url: candidateUrl,
                proxyConfigured: Boolean(proxyBaseUrl),
                proxyUsed: discovered.useProxy,
              },
              path: '/api/feeds',
              method: 'POST',
            });
          }
          return Response.json(
            { error: redactUrlCredentials(discovered.error), field: 'url' },
            { status: 422 },
          );
        }
        if (
          discover &&
          discovered.sourceType === 'rss' &&
          discovered.candidates.length > 1
        ) {
          return Response.json(
            {
              error:
                'Multiple feeds were found at this website; select individual stream URLs',
              field: 'url',
            },
            { status: 422 },
          );
        }
        const scopedAuth = scopePersistedStreamCredentials(
          candidateContext,
          discovered.normalizedUrl,
        );
        const fallbackTitle = resolveFallbackStreamTitle({
          candidateTitle: !discover
            ? (candidateTitlesByUrl.get(candidateUrl) ?? '')
            : '',
          normalizedUrl: discovered.normalizedUrl,
          fetchTitle: discovered.fetchResult.title,
          discoveredDefaultTitle: discovered.defaultTitle,
          discoveredHasStreamTitle: Boolean(
            discovered.candidates[0]?.hasStreamTitle,
          ),
        });
        resolved = {
          requestedUrl: candidateUrl,
          sourceType: discovered.sourceType,
          normalizedUrl: discovered.normalizedUrl,
          redirectedFromUrl:
            discovered.sourceType === 'rss'
              ? (discovered.candidates[0]?.redirectedFromUrl ?? null)
              : null,
          sourceMetadata: discovered.sourceMetadata,
          useProxy: discovered.useProxy,
          hasStreamTitle: fallbackTitle.hasStreamTitle,
          fetchResult: discovered.fetchResult,
          defaultTitle: fallbackTitle.defaultTitle,
          authFingerprint: candidateContext.authFingerprint,
          ...scopedAuth,
        };
      }

      const existingResolvedId = findExistingSubscribedFeedId(
        resolved.normalizedUrl,
        db,
      );
      if (existingResolvedId) {
        return Response.json(
          {
            error: 'Feed URL already exists',
            field: 'url',
            feedId: existingResolvedId,
          },
          { status: 409 },
        );
      }

      if (!seenCanonicalUrls.has(resolved.normalizedUrl)) {
        seenCanonicalUrls.add(resolved.normalizedUrl);
        resolvedStreams.push(resolved);
      }
    }

    const createdIds: string[] = [];
    const singleCustomTitle =
      resolvedStreams.length === 1 ? requestedTitle : '';
    try {
      for (const stream of resolvedStreams) {
        const id = crypto.randomUUID();
        persistFeedStream({
          db,
          id,
          stream,
          requestedTitle: singleCustomTitle,
          category,
          fetchFullText,
          cssSelector,
          removeSelector,
          nowMs,
        });
        createdIds.push(id);
        deleteCachedFeedPreview(
          stream.requestedUrl,
          proxyBaseUrl,
          stream.authFingerprint,
        );
        deleteCachedFeedPreview(
          stream.normalizedUrl,
          proxyBaseUrl,
          stream.authFingerprint,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      if (msg.includes('UNIQUE constraint')) {
        return Response.json(
          { error: 'Feed URL already exists', field: 'url' },
          { status: 409 },
        );
      }
      return Response.json({ error: 'Failed to create feed' }, { status: 500 });
    }

    wakePoller();
    const createdFeeds = createdIds
      .map(
        (createdId) =>
          db.prepare('SELECT * FROM feeds WHERE id = ?').get(createdId) as
            Record<string, unknown> | undefined,
      )
      .filter((row): row is Record<string, unknown> => Boolean(row))
      .map((row) => redactFeedSecrets(row));
    return Response.json(
      { feed: createdFeeds[0] ?? null, feeds: createdFeeds },
      { status: 201 },
    );
  }

  const requestedUrl = body.url;
  if (
    !requestedUrl ||
    typeof requestedUrl !== 'string' ||
    !requestedUrl.trim()
  ) {
    return Response.json(
      { error: 'Feed URL is required', field: 'url' },
      { status: 400 },
    );
  }

  const resolvedContext = resolveCandidateAuthContext(
    requestedUrl,
    authFields,
    originScopeUrl,
  );
  if (!resolvedContext.valid) {
    return Response.json(
      { error: resolvedContext.error, field: resolvedContext.field },
      { status: 400 },
    );
  }
  const candidateContext = resolvedContext.context;
  const url = candidateContext.cleanUrl;
  const id = crypto.randomUUID();

  if (findExistingSubscribedFeedId(url, db)) {
    return Response.json(
      { error: 'Feed URL already exists', field: 'url' },
      { status: 409 },
    );
  }

  let resolvedStream: ResolvedStreamToPersist;
  const cached = getCachedFeedPreview(
    url,
    proxyBaseUrl,
    nowMs,
    candidateContext.authFingerprint,
  );
  const canReuseCached =
    cached !== null && (!cached.useProxy || cached.autoEnabledProxy);
  if (canReuseCached && cached) {
    const existingCachedId = findExistingSubscribedFeedId(
      cached.normalizedUrl,
      db,
    );
    if (existingCachedId) {
      return Response.json(
        {
          error: 'Feed URL already exists',
          field: 'url',
          feedId: existingCachedId,
        },
        { status: 409 },
      );
    }
    resolvedStream = toPersistableStream(candidateContext, cached);
  } else {
    const discovered = await discoverAndValidateFeedSource({
      url,
      proxyBaseUrl,
      discover,
      ...(candidateContext.outboundHeaders.authorization
        ? { authorization: candidateContext.outboundHeaders.authorization }
        : {}),
      ...(candidateContext.outboundHeaders.cookie
        ? { cookie: candidateContext.outboundHeaders.cookie }
        : {}),
      ...(candidateContext.outboundHeaders.userAgent
        ? { userAgent: candidateContext.outboundHeaders.userAgent }
        : {}),
    });
    if (!discovered.ok) {
      if (discovered.sourceType === 'reddit') {
        recordAppError({
          source: 'api.feeds.create',
          error: new Error(discovered.error || 'Reddit validation failed'),
          details: {
            url,
            proxyConfigured: Boolean(proxyBaseUrl),
            proxyUsed: discovered.useProxy,
          },
          path: '/api/feeds',
          method: 'POST',
        });
      }
      return Response.json(
        {
          error: redactUrlCredentials(discovered.error),
          field: 'url',
        },
        { status: 422 },
      );
    }

    if (
      discover &&
      discovered.sourceType === 'rss' &&
      discovered.candidates.length > 1
    ) {
      const cleanCandidateUrls = discovered.candidates.map((candidate) =>
        redactUrlCredentials(candidate.url),
      );
      const placeholders = cleanCandidateUrls.map(() => '?').join(', ');
      const existingRows = db
        .prepare(`SELECT url FROM feeds WHERE url IN (${placeholders})`)
        .all(...cleanCandidateUrls) as Array<{
        url: string;
      }>;
      const existingUrls = new Set(existingRows.map((row) => row.url));
      cacheDiscoveredFeedPreview({
        requestedUrl: url,
        discovered,
        proxyBaseUrl,
        outboundHeaders: candidateContext.outboundHeaders,
        nowMs,
      });

      return Response.json(
        {
          candidates: discovered.candidates.map((candidate) => {
            const cleanCandidateUrl = redactUrlCredentials(candidate.url);
            return {
              url: cleanCandidateUrl,
              ...(candidate.redirectedFromUrl
                ? {
                    redirectedFromUrl: redactUrlCredentials(
                      candidate.redirectedFromUrl,
                    ),
                  }
                : {}),
              title:
                candidate.title === candidate.url
                  ? cleanCandidateUrl
                  : candidate.title,
              type: candidate.type,
              format: candidate.format,
              ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
              ...(candidate.siteUrl
                ? { siteUrl: redactUrlCredentials(candidate.siteUrl) }
                : {}),
              ...(candidate.description
                ? { description: candidate.description }
                : {}),
              alreadySubscribed: existingUrls.has(cleanCandidateUrl),
            };
          }),
        },
        { status: 200 },
      );
    }

    const existingAfterDiscovery = findExistingSubscribedFeedId(
      discovered.normalizedUrl,
      db,
    );
    if (existingAfterDiscovery) {
      return Response.json(
        {
          error: 'Feed URL already exists',
          field: 'url',
          feedId: existingAfterDiscovery,
        },
        { status: 409 },
      );
    }

    const scopedAuth = scopePersistedStreamCredentials(
      candidateContext,
      discovered.normalizedUrl,
    );
    const fallbackTitle = resolveFallbackStreamTitle({
      candidateTitle: !discover ? candidateTitle : '',
      normalizedUrl: discovered.normalizedUrl,
      fetchTitle: discovered.fetchResult.title,
      discoveredDefaultTitle: discovered.defaultTitle,
      discoveredHasStreamTitle: Boolean(
        discovered.candidates[0]?.hasStreamTitle,
      ),
    });
    resolvedStream = {
      requestedUrl: url,
      sourceType: discovered.sourceType,
      normalizedUrl: discovered.normalizedUrl,
      redirectedFromUrl:
        discovered.sourceType === 'rss'
          ? (discovered.candidates[0]?.redirectedFromUrl ?? null)
          : null,
      sourceMetadata: discovered.sourceMetadata,
      useProxy: discovered.useProxy,
      hasStreamTitle: fallbackTitle.hasStreamTitle,
      fetchResult: discovered.fetchResult,
      defaultTitle: fallbackTitle.defaultTitle,
      authFingerprint: candidateContext.authFingerprint,
      ...scopedAuth,
    };
  }

  try {
    persistFeedStream({
      db,
      id,
      stream: resolvedStream,
      requestedTitle,
      category,
      fetchFullText,
      cssSelector,
      removeSelector,
      nowMs,
    });
    deleteCachedFeedPreview(url, proxyBaseUrl, resolvedStream.authFingerprint);
    deleteCachedFeedPreview(
      resolvedStream.normalizedUrl,
      proxyBaseUrl,
      resolvedStream.authFingerprint,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    if (msg.includes('UNIQUE constraint')) {
      return Response.json(
        { error: 'Feed URL already exists', field: 'url' },
        { status: 409 },
      );
    }
    return Response.json({ error: 'Failed to create feed' }, { status: 500 });
  }

  wakePoller();
  const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  return Response.json(
    { feed: feed ? redactFeedSecrets(feed) : null },
    { status: 201 },
  );
};
