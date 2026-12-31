import type { RequestHandler } from './$types';
import {
  isArticleOpenMode,
  type ArticleOpenMode,
} from '#lib/constants/article-open-modes.ts';
import { normalizeCategory } from '#lib/category.ts';
import { snoozedUnreadCountSql } from '#lib/server/snoozed-unread.ts';
import { getDb } from '#lib/server/db/index.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { isRedditUrl, normalizeRedditUrl } from '#lib/server/sources/reddit.ts';
import {
  buildWebScrapeCacheFingerprint,
  validateWebScrapeSelectors,
  type WebScrapeSelectors,
} from '#lib/server/sources/web-scrape.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { validateCssSelector } from '#lib/server/archive.ts';
import {
  extractFeedUrlCredentials,
  protectFeedCustomHeaders,
  protectFeedSecret,
  redactFeedSecrets,
  redactUrlCredentials,
  validateFeedAuthRequestFields,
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
  buildDiscoveredCandidateOptions,
  cacheDiscoveredFeedPreview,
  deleteCachedFeedPreview,
  findExistingSubscribedFeedId,
  getCachedFeedDiscovery,
  getCachedFeedPreview,
  parseFeedOriginScopeUrl,
  resolveCandidateAuthContext,
  scopePersistedStreamCredentials,
  type CachedPreviewStream,
  type CandidateAuthContext,
} from '#lib/server/feed-preview.ts';
import {
  normalizePublicBlogrollUrl,
  type FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { withFallbackIcon } from '#lib/server/feed/favicon.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
} from '#lib/server/auth/tokens.ts';
import {
  buildWebhookFeedUrl,
  buildWebhookIngestPath,
  buildWebhookIngestUrl,
  generateWebhookIngestToken,
  MAX_WEBHOOK_FEED_TITLE_LENGTH,
  WEBHOOK_SOURCE_TYPE,
} from '#lib/server/webhook-ingest.ts';
import crypto from 'node:crypto';

const MAX_MULTI_SUBSCRIBE_URLS = 25;

type ResolvedStreamToPersist = {
  requestedUrl: string;
  sourceType: 'reddit' | 'rss' | 'web_scrape';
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
  customHeaders: Record<string, string>;
  userAgent: string;
  authFingerprint: string;
};

function toPersistableStream(
  context: CandidateAuthContext,
  cached: CachedPreviewStream,
  originScopeUrl: string | null,
): ResolvedStreamToPersist {
  const scopedAuth = scopePersistedStreamCredentials(
    context,
    cached.normalizedUrl,
    originScopeUrl,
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
  openMode: ArticleOpenMode | null;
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
    openMode,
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
  const encryptedCustomHeaders =
    Object.keys(stream.customHeaders).length > 0
      ? protectFeedCustomHeaders(stream.customHeaders)
      : '';
  const validatedBlogrollUrl =
    normalizePublicBlogrollUrl(stream.fetchResult.blogrollUrl) ?? null;

  db.transaction(() => {
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, custom_title, description, site_url, blogroll_url, icon_url,
        category, source_type, source_metadata, use_proxy, open_mode,
        fetch_full_text, css_selector, remove_selector, redirected_from_url, last_http_status,
        auth_username, auth_password, cookie_header, custom_headers, user_agent,
        etag, last_modified_header, last_fetch_status, last_fetch_at,
        poll_interval_mins, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'success', ?, NULL, ?, ?)`,
    ).run(
      id,
      stream.normalizedUrl,
      coerceText(resolvedTitle),
      isCustomTitle ? 1 : 0,
      feedDescription,
      redactUrlCredentials(stream.fetchResult.link || ''),
      validatedBlogrollUrl,
      redactUrlCredentials(stream.fetchResult.imageUrl || ''),
      category || '',
      stream.sourceType,
      stream.sourceMetadata,
      stream.useProxy ? 1 : 0,
      openMode,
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
      encryptedCustomHeaders,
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
      `SELECT f.id, f.url, f.title, f.description, f.site_url, f.blogroll_url, f.category,
              f.icon_url, f.enabled, f.hide_globally, f.ignore_entry_updates, f.snoozed_until, f.use_proxy, f.fetch_full_text, f.css_selector, f.remove_selector, f.url_rewrite_rules,
              f.auth_username, f.user_agent, f.auth_password, f.cookie_header, f.custom_headers,
              f.error_count, f.poll_suspended_reason, f.last_http_status, f.redirected_from_url, f.last_fetch_status, f.last_fetch_at, f.last_error,
              f.source_type, f.source_metadata, f.webhook_token_prefix, f.created_at, f.updated_at,
              COUNT(CASE WHEN COALESCE(a.read, 0) = 0 AND COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) - ${snoozedUnreadCountSql('f.id')} AS unread_count,
              (SELECT COUNT(*) FROM articles INDEXED BY idx_articles_saved_order
               WHERE saved = 1 AND feed_id = f.id) AS saved_count,
              COUNT(CASE WHEN COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) AS visible_count,
              COUNT(a.id) AS article_count,
              MAX(a.published_at) AS last_published_at
       FROM feeds f
       LEFT JOIN articles a ON a.feed_id = f.id
       WHERE ${excludeSavedPagesFeedSql('f', db)}
       GROUP BY f.id
       ORDER BY f.title ASC`,
    )
    .all(Date.now()) as Array<{
    id: string;
    enabled: number;
    auth_password: string | null;
    cookie_header: string | null;
    custom_headers: string | null;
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
      ...redactFeedSecrets(feed),
      health: healthByFeed.get(feed.id) ?? null,
    })),
    totalUnread,
  });
};

export const POST: RequestHandler = async ({
  request,
  locals,
  url: requestUrl,
}) => {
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

  if (body.source_type === WEBHOOK_SOURCE_TYPE) {
    if (!requestedTitle) {
      return Response.json(
        { error: 'Feed title is required for webhook feeds', field: 'title' },
        { status: 400 },
      );
    }
    if (requestedTitle.length > MAX_WEBHOOK_FEED_TITLE_LENGTH) {
      return Response.json(
        {
          error: `Feed title must be ${MAX_WEBHOOK_FEED_TITLE_LENGTH} characters or fewer`,
          field: 'title',
        },
        { status: 400 },
      );
    }

    let webhookOpenMode: ArticleOpenMode | null = null;
    if (
      body.open_mode !== undefined &&
      body.open_mode !== null &&
      body.open_mode !== ''
    ) {
      if (!isArticleOpenMode(body.open_mode)) {
        return Response.json(
          { error: 'Invalid open mode', field: 'open_mode' },
          { status: 400 },
        );
      }
      webhookOpenMode = body.open_mode;
    }

    const db = getDb();
    const nowMs = Date.now();
    const id = crypto.randomUUID();
    const syntheticUrl = buildWebhookFeedUrl(id);
    const { secret, tokenPrefix, tokenHash } = generateWebhookIngestToken();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, custom_title, description, site_url, icon_url,
        category, source_type, source_metadata, webhook_token_prefix, webhook_token_hash,
        open_mode, last_fetch_status, last_fetch_at, poll_interval_mins,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, '', '', '', ?, ?, '{}', ?, ?, ?, 'never', NULL, NULL, ?, ?)`,
    ).run(
      id,
      syntheticUrl,
      requestedTitle,
      category,
      WEBHOOK_SOURCE_TYPE,
      tokenPrefix,
      tokenHash,
      webhookOpenMode,
      nowMs,
      nowMs,
    );

    const createdRow = db
      .prepare('SELECT * FROM feeds WHERE id = ?')
      .get(id) as Record<string, unknown>;
    const webhookPath = buildWebhookIngestPath(secret);
    const webhookUrl = buildWebhookIngestUrl(requestUrl.origin, secret);

    return new Response(
      JSON.stringify({
        feed: redactFeedSecrets(createdRow),
        webhookToken: secret,
        webhookPath,
        webhookUrl,
      }),
      {
        status: 201,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
          'Referrer-Policy': NO_REFERRER_POLICY,
        },
      },
    );
  }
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

  let requestedUseProxy = false;
  if (body.use_proxy !== undefined) {
    if (typeof body.use_proxy !== 'boolean') {
      return Response.json(
        { error: 'use_proxy must be a boolean', field: 'use_proxy' },
        { status: 400 },
      );
    }
    requestedUseProxy = body.use_proxy;
  }

  let openMode: ArticleOpenMode | null = null;
  if (
    body.open_mode !== undefined &&
    body.open_mode !== null &&
    body.open_mode !== ''
  ) {
    if (!isArticleOpenMode(body.open_mode)) {
      return Response.json(
        { error: 'Invalid open mode', field: 'open_mode' },
        { status: 400 },
      );
    }
    openMode = body.open_mode;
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

  const originScopeValidation = parseFeedOriginScopeUrl(body.origin_url);
  if (!originScopeValidation.valid) {
    return Response.json(
      {
        error: originScopeValidation.error,
        field: originScopeValidation.field,
      },
      { status: 400 },
    );
  }
  const originScopeUrl = originScopeValidation.originScopeUrl;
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
      if (discover) {
        const effectiveRequestedUseProxy =
          requestedUseProxy &&
          !candidateContext.outboundHeaders.hasSensitiveAuthHeaders;
        const cachedDiscovery = getCachedFeedDiscovery(
          candidateContext.cleanUrl,
          proxyBaseUrl,
          nowMs,
          candidateContext.authFingerprint,
        );
        const canReuseCachedDiscovery =
          cachedDiscovery !== null &&
          (candidateContext.outboundHeaders.hasSensitiveAuthHeaders
            ? !cachedDiscovery.useProxy
            : effectiveRequestedUseProxy
              ? cachedDiscovery.useProxy
              : !cachedDiscovery.useProxy || cachedDiscovery.autoEnabledProxy);
        if (canReuseCachedDiscovery && cachedDiscovery) {
          return Response.json(
            {
              error:
                'Multiple feeds were found at this website; select individual stream URLs',
              field: 'url',
            },
            { status: 422 },
          );
        }
      }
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
      const effectiveRequestedUseProxy =
        requestedUseProxy &&
        !candidateContext.outboundHeaders.hasSensitiveAuthHeaders;
      const cached = getCachedFeedPreview(
        candidateUrl,
        proxyBaseUrl,
        nowMs,
        candidateContext.authFingerprint,
        { discover },
      );
      const canReuseCached =
        cached !== null &&
        (candidateContext.outboundHeaders.hasSensitiveAuthHeaders
          ? !cached.useProxy
          : effectiveRequestedUseProxy
            ? cached.useProxy
            : !cached.useProxy || cached.autoEnabledProxy);
      let resolved: ResolvedStreamToPersist;

      let usedHtmlDiscovery = false;
      if (canReuseCached && cached) {
        resolved = {
          ...toPersistableStream(candidateContext, cached, originScopeUrl),
          useProxy: Boolean(requestedUseProxy || cached.useProxy),
        };
      } else {
        const discovered = await discoverAndValidateFeedSource({
          url: candidateUrl,
          proxyBaseUrl,
          requestedUseProxy: effectiveRequestedUseProxy,
          discover,
          discoverFallbackIcon: false,
          ...(candidateContext.outboundHeaders.authorization
            ? { authorization: candidateContext.outboundHeaders.authorization }
            : {}),
          ...(candidateContext.outboundHeaders.cookie
            ? { cookie: candidateContext.outboundHeaders.cookie }
            : {}),
          ...(candidateContext.outboundHeaders.customHeaders
            ? { customHeaders: candidateContext.outboundHeaders.customHeaders }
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
          cacheDiscoveredFeedPreview({
            requestedUrl: candidateUrl,
            discovered,
            proxyBaseUrl,
            outboundHeaders: candidateContext.outboundHeaders,
            nowMs,
          });
          return Response.json(
            {
              error:
                'Multiple feeds were found at this website; select individual stream URLs',
              field: 'url',
            },
            { status: 422 },
          );
        }
        usedHtmlDiscovery = Boolean(discovered.usedHtmlDiscovery);
        const scopedAuth = scopePersistedStreamCredentials(
          candidateContext,
          discovered.normalizedUrl,
          originScopeUrl,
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
          useProxy: Boolean(requestedUseProxy || discovered.useProxy),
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
        { redirectedFromUrl: resolved.redirectedFromUrl },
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

      if (
        !canReuseCached &&
        !usedHtmlDiscovery &&
        resolved.sourceType === 'rss' &&
        !resolved.fetchResult.imageUrl
      ) {
        resolved = {
          ...resolved,
          fetchResult: await withFallbackIcon(resolved.fetchResult, {
            feedUrl: resolved.normalizedUrl,
            proxyBaseUrl: resolved.useProxy ? proxyBaseUrl : undefined,
            userAgent: resolved.userAgent || undefined,
          }),
        };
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
          openMode,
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

  const singleEffectiveRequestedUseProxy =
    requestedUseProxy &&
    !candidateContext.outboundHeaders.hasSensitiveAuthHeaders;

  if (discover) {
    const cachedDiscovery = getCachedFeedDiscovery(
      url,
      proxyBaseUrl,
      nowMs,
      candidateContext.authFingerprint,
    );
    const canReuseCachedDiscovery =
      cachedDiscovery !== null &&
      (candidateContext.outboundHeaders.hasSensitiveAuthHeaders
        ? !cachedDiscovery.useProxy
        : singleEffectiveRequestedUseProxy
          ? cachedDiscovery.useProxy
          : !cachedDiscovery.useProxy || cachedDiscovery.autoEnabledProxy);
    if (canReuseCachedDiscovery && cachedDiscovery) {
      return Response.json(
        {
          candidates: buildDiscoveredCandidateOptions(
            cachedDiscovery.candidates,
            { db },
          ),
        },
        { status: 200 },
      );
    }
  }

  if (findExistingSubscribedFeedId(url, db)) {
    return Response.json(
      { error: 'Feed URL already exists', field: 'url' },
      { status: 409 },
    );
  }

  let resolvedStream: ResolvedStreamToPersist;
  const effectivePreviewAuthFingerprint =
    requestedSourceType === 'web_scrape' && webScrapeSelectors
      ? `${candidateContext.authFingerprint}::web_scrape:${buildWebScrapeCacheFingerprint(webScrapeSelectors)}`
      : candidateContext.authFingerprint;
  const cached = getCachedFeedPreview(
    url,
    proxyBaseUrl,
    nowMs,
    effectivePreviewAuthFingerprint,
    { discover: requestedSourceType === 'web_scrape' ? false : discover },
  );
  const canReuseCached =
    cached !== null &&
    (requestedSourceType === 'web_scrape'
      ? cached.sourceType === 'web_scrape'
      : cached.sourceType !== 'web_scrape') &&
    (candidateContext.outboundHeaders.hasSensitiveAuthHeaders
      ? !cached.useProxy
      : singleEffectiveRequestedUseProxy
        ? cached.useProxy
        : !cached.useProxy || cached.autoEnabledProxy);
  if (canReuseCached && cached) {
    const candidateStream = {
      ...toPersistableStream(candidateContext, cached, originScopeUrl),
      authFingerprint: effectivePreviewAuthFingerprint,
      useProxy: Boolean(requestedUseProxy || cached.useProxy),
    };
    const existingCachedId = findExistingSubscribedFeedId(
      candidateStream.normalizedUrl,
      db,
      { redirectedFromUrl: candidateStream.redirectedFromUrl },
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
    resolvedStream = candidateStream;
  } else {
    const discovered = await discoverAndValidateFeedSource({
      url,
      ...(requestedSourceType
        ? { sourceType: requestedSourceType, webScrapeSelectors }
        : {}),
      proxyBaseUrl,
      requestedUseProxy: singleEffectiveRequestedUseProxy,
      discover: requestedSourceType === 'web_scrape' ? false : discover,
      discoverFallbackIcon: false,
      ...(candidateContext.outboundHeaders.authorization
        ? { authorization: candidateContext.outboundHeaders.authorization }
        : {}),
      ...(candidateContext.outboundHeaders.cookie
        ? { cookie: candidateContext.outboundHeaders.cookie }
        : {}),
      ...(candidateContext.outboundHeaders.customHeaders
        ? { customHeaders: candidateContext.outboundHeaders.customHeaders }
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
          field: discovered.errorField ?? 'url',
        },
        { status: 422 },
      );
    }

    if (
      discover &&
      discovered.sourceType === 'rss' &&
      discovered.candidates.length > 1
    ) {
      cacheDiscoveredFeedPreview({
        requestedUrl: url,
        discovered,
        proxyBaseUrl,
        outboundHeaders: candidateContext.outboundHeaders,
        nowMs,
      });

      return Response.json(
        {
          candidates: buildDiscoveredCandidateOptions(discovered.candidates, {
            db,
          }),
        },
        { status: 200 },
      );
    }

    const discoveredRedirectedFromUrl =
      discovered.sourceType === 'rss'
        ? (discovered.candidates[0]?.redirectedFromUrl ?? null)
        : null;
    const existingAfterDiscovery = findExistingSubscribedFeedId(
      discovered.normalizedUrl,
      db,
      { redirectedFromUrl: discoveredRedirectedFromUrl },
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

    let resolvedFetchResult = discovered.fetchResult;
    const resolvedUseProxy = Boolean(requestedUseProxy || discovered.useProxy);
    if (
      !discovered.usedHtmlDiscovery &&
      discovered.sourceType === 'rss' &&
      !resolvedFetchResult.imageUrl
    ) {
      resolvedFetchResult = await withFallbackIcon(resolvedFetchResult, {
        feedUrl: discovered.normalizedUrl,
        proxyBaseUrl: resolvedUseProxy ? proxyBaseUrl : undefined,
        userAgent: candidateContext.outboundHeaders.userAgent,
      });
    }

    const scopedAuth = scopePersistedStreamCredentials(
      candidateContext,
      discovered.normalizedUrl,
      originScopeUrl,
    );
    const fallbackTitle = resolveFallbackStreamTitle({
      candidateTitle: !discover ? candidateTitle : '',
      normalizedUrl: discovered.normalizedUrl,
      fetchTitle: resolvedFetchResult.title,
      discoveredDefaultTitle: discovered.defaultTitle,
      discoveredHasStreamTitle: Boolean(
        discovered.candidates[0]?.hasStreamTitle,
      ),
    });
    resolvedStream = {
      requestedUrl: url,
      sourceType: discovered.sourceType,
      normalizedUrl: discovered.normalizedUrl,
      redirectedFromUrl: discoveredRedirectedFromUrl,
      sourceMetadata: discovered.sourceMetadata,
      useProxy: resolvedUseProxy,
      hasStreamTitle: fallbackTitle.hasStreamTitle,
      fetchResult: resolvedFetchResult,
      defaultTitle: fallbackTitle.defaultTitle,
      authFingerprint: effectivePreviewAuthFingerprint,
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
      openMode,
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
