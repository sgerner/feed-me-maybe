import type { RequestHandler } from './$types';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  parseCssSelectorFields,
  previewPublisherArticle,
} from '#lib/server/archive.ts';
import {
  type DraftFeedPublisherAuthInput,
  extractFeedUrlCredentials,
  parseAndValidateFeedCustomHeaders,
  redactUrlCredentials,
  validateFeedAuthPassword,
  validateFeedAuthUsername,
  validateFeedCookieHeader,
  validateFeedUserAgent,
  validateNoConflictingAuthorization,
} from '#lib/server/feed-auth.ts';
import {
  normalizeFeedInputUrl,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import { readSchemaTolerantFeedPublisherAuth } from '#lib/server/feed/article-crawl.ts';
import {
  applyUrlRewriteRule,
  parseUrlRewriteRuleField,
} from '#lib/server/feed/url-rewrite.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';

type PreviewArticleRow = {
  id: string;
  title: string;
  url: string;
  external_url: string | null;
};

const UNOWNED_PREVIEW_URL_RESPONSE = {
  error: 'Preview URL must belong to a stored article of this feed',
  field: 'url',
} as const;

function parseRawPreviewUrl(
  rawUrl: unknown,
): { valid: true; url: string | null } | { valid: false; response: Response } {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') {
    return { valid: true, url: null };
  }
  if (typeof rawUrl !== 'string') {
    return {
      valid: false,
      response: Response.json(
        { error: 'url must be a string', field: 'url' },
        { status: 400 },
      ),
    };
  }
  return { valid: true, url: rawUrl.trim() };
}

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const db = getDb();
  const feed = db
    .prepare(
      `SELECT id, use_proxy, css_selector, remove_selector, url_rewrite_rules
       FROM feeds
       WHERE id = ?
         AND ${excludeSavedPagesFeedSql(undefined, db)}`,
    )
    .get(params.id) as
    | {
        id: string;
        use_proxy: number;
        css_selector: string | null;
        remove_selector: string | null;
        url_rewrite_rules: string | null;
      }
    | undefined;
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const selectorFields = parseCssSelectorFields(body, {
    cssSelector: (feed.css_selector ?? '').trim(),
    removeSelector: (feed.remove_selector ?? '').trim(),
  });
  if (!selectorFields.valid) {
    return Response.json(
      { error: selectorFields.error, field: selectorFields.field },
      { status: 400 },
    );
  }
  const { cssSelector, removeSelector } = selectorFields;

  const urlRewriteField = parseUrlRewriteRuleField(body, {
    urlRewriteRules: (feed.url_rewrite_rules ?? '').trim(),
  });
  if (!urlRewriteField.valid) {
    return Response.json(
      { error: urlRewriteField.error, field: urlRewriteField.field },
      { status: 400 },
    );
  }
  const { urlRewriteRules } = urlRewriteField;

  let useProxy = Boolean(feed.use_proxy);
  if (body.use_proxy !== undefined) {
    if (typeof body.use_proxy !== 'boolean') {
      return Response.json(
        { error: 'use_proxy must be a boolean', field: 'use_proxy' },
        { status: 400 },
      );
    }
    useProxy = body.use_proxy;
  }

  let draftFeedUrl: string | undefined;
  let embeddedUsername = '';
  let embeddedPassword = '';
  let hadEmbeddedUrlCredentials = false;
  if (body.feed_url !== undefined && body.feed_url !== null) {
    if (typeof body.feed_url !== 'string') {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
        { status: 400 },
      );
    }
    const trimmedFeedUrl = body.feed_url.trim();
    if (trimmedFeedUrl) {
      const extracted = extractFeedUrlCredentials(
        normalizeFeedInputUrl(trimmedFeedUrl),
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
        draftFeedUrl = normalizeFeedUrl(
          validatePublicUrl(extracted.cleanUrl).href,
        );
      } catch {
        return Response.json(
          { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
          { status: 400 },
        );
      }
    }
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

  const usernameValidation = validateFeedAuthUsername(body.auth_username);
  if (!usernameValidation.valid) {
    return Response.json(
      { error: usernameValidation.error, field: usernameValidation.field },
      { status: 400 },
    );
  }
  const passwordValidation = validateFeedAuthPassword(body.auth_password);
  if (!passwordValidation.valid) {
    return Response.json(
      { error: passwordValidation.error, field: passwordValidation.field },
      { status: 400 },
    );
  }
  const cookieValidation = validateFeedCookieHeader(body.cookie_header);
  if (!cookieValidation.valid) {
    return Response.json(
      { error: cookieValidation.error, field: cookieValidation.field },
      { status: 400 },
    );
  }
  const customHeadersValidation = parseAndValidateFeedCustomHeaders(
    body.custom_headers,
  );
  if (!customHeadersValidation.valid) {
    return Response.json(
      {
        error: customHeadersValidation.error,
        field: customHeadersValidation.field,
      },
      { status: 400 },
    );
  }
  const userAgentValidation = validateFeedUserAgent(body.user_agent);
  if (!userAgentValidation.valid) {
    return Response.json(
      { error: userAgentValidation.error, field: userAgentValidation.field },
      { status: 400 },
    );
  }

  const draftConflictValidation = validateNoConflictingAuthorization({
    authUsername:
      body.auth_username === null
        ? ''
        : body.auth_username !== undefined
          ? usernameValidation.value
          : embeddedUsername,
    authPassword:
      body.auth_password === null || body.clear_auth_password === true
        ? ''
        : body.auth_password !== undefined && passwordValidation.value
          ? passwordValidation.value
          : embeddedPassword,
    customHeaders:
      body.custom_headers === null || body.clear_custom_headers === true
        ? {}
        : customHeadersValidation.value,
  });
  if (!draftConflictValidation.valid) {
    return Response.json(
      {
        error: draftConflictValidation.error,
        field: draftConflictValidation.field,
      },
      { status: 400 },
    );
  }

  const hasDraftAuthOverrides =
    draftFeedUrl !== undefined ||
    body.auth_username !== undefined ||
    body.auth_password !== undefined ||
    body.clear_auth_password !== undefined ||
    body.cookie_header !== undefined ||
    body.clear_cookie_header !== undefined ||
    body.custom_headers !== undefined ||
    body.clear_custom_headers !== undefined ||
    body.user_agent !== undefined;

  const draftAuth: DraftFeedPublisherAuthInput | undefined =
    hasDraftAuthOverrides
      ? {
          ...(draftFeedUrl ? { feedUrl: draftFeedUrl } : {}),
          embeddedUsername,
          embeddedPassword,
          hadEmbeddedUrlCredentials,
          hasAuthUsername: body.auth_username !== undefined,
          authUsername:
            body.auth_username === null ? '' : usernameValidation.value,
          authPassword:
            body.auth_password === null
              ? null
              : body.auth_password !== undefined
                ? passwordValidation.value
                : undefined,
          clearAuthPassword:
            body.clear_auth_password === true || body.auth_password === null,
          cookieHeader:
            body.cookie_header === null
              ? null
              : body.cookie_header !== undefined
                ? cookieValidation.value
                : undefined,
          clearCookieHeader:
            body.clear_cookie_header === true || body.cookie_header === null,
          customHeaders:
            body.custom_headers === null
              ? null
              : body.custom_headers !== undefined
                ? customHeadersValidation.value
                : undefined,
          clearCustomHeaders:
            body.clear_custom_headers === true || body.custom_headers === null,
          hasUserAgent: body.user_agent !== undefined,
          userAgent: body.user_agent === null ? '' : userAgentValidation.value,
        }
      : undefined;

  const rawArticleId = body.article_id ?? body.articleId;
  const rawUrl = body.url;

  let article: PreviewArticleRow | undefined;
  if (
    rawArticleId !== undefined &&
    rawArticleId !== null &&
    rawArticleId !== ''
  ) {
    if (typeof rawArticleId !== 'string') {
      return Response.json(
        { error: 'article_id must be a string', field: 'article_id' },
        { status: 400 },
      );
    }
    article = db
      .prepare(
        'SELECT id, title, url, external_url FROM articles WHERE id = ? AND feed_id = ?',
      )
      .get(rawArticleId.trim(), params.id) as PreviewArticleRow | undefined;
    if (!article) {
      return Response.json(
        { error: 'Article not found in this feed', field: 'article_id' },
        { status: 404 },
      );
    }
    const parsedUrl = parseRawPreviewUrl(rawUrl);
    if (!parsedUrl.valid) {
      return parsedUrl.response;
    }
    if (
      parsedUrl.url !== null &&
      parsedUrl.url !== article.url &&
      parsedUrl.url !== (article.external_url || '').trim()
    ) {
      return Response.json(UNOWNED_PREVIEW_URL_RESPONSE, { status: 400 });
    }
  } else {
    const parsedUrl = parseRawPreviewUrl(rawUrl);
    if (!parsedUrl.valid) {
      return parsedUrl.response;
    }
    if (parsedUrl.url !== null) {
      article = db
        .prepare(
          `
            SELECT id, title, url, external_url
            FROM articles
            WHERE feed_id = ?
              AND (url = ? OR external_url = ?)
            ORDER BY COALESCE(published_at, fetched_at) DESC, fetched_at DESC
            LIMIT 1
          `,
        )
        .get(params.id, parsedUrl.url, parsedUrl.url) as
        PreviewArticleRow | undefined;
      if (!article) {
        return Response.json(UNOWNED_PREVIEW_URL_RESPONSE, { status: 400 });
      }
    } else {
      article = db
        .prepare(
          `
            SELECT id, title, url, external_url
            FROM articles
            WHERE feed_id = ?
            ORDER BY CASE
                       WHEN COALESCE(hidden, 0) = 0
                         AND COALESCE(rejected, 0) = 0
                         AND COALESCE(thumbs_down, 0) = 0
                         AND cleared_at IS NULL
                       THEN 0
                       ELSE 1
                     END ASC,
                     COALESCE(published_at, fetched_at) DESC,
                     fetched_at DESC,
                     id DESC
            LIMIT 1
          `,
        )
        .get(params.id) as PreviewArticleRow | undefined;
      if (!article) {
        return Response.json(
          { error: 'This feed has no stored articles to preview yet.' },
          { status: 422 },
        );
      }
    }
  }

  const rawTargetUrl = (article.external_url || '').trim() || article.url;
  if (!rawTargetUrl) {
    return Response.json(
      { error: 'Selected article has no publisher URL.' },
      { status: 422 },
    );
  }

  const rewrittenTarget = applyUrlRewriteRule(rawTargetUrl, urlRewriteRules);
  if (!rewrittenTarget.ok) {
    return Response.json(
      { error: rewrittenTarget.error, field: 'url_rewrite_rules' },
      { status: 422 },
    );
  }
  const targetUrl = rewrittenTarget.url;

  const auth = readSchemaTolerantFeedPublisherAuth(
    db,
    params.id,
    targetUrl,
    draftAuth,
  );
  if (auth.unreadableError) {
    return Response.json({ error: auth.unreadableError }, { status: 422 });
  }
  const proxyBaseUrl =
    useProxy && !auth.hasSensitiveHeaders
      ? getConfiguredProxyBaseUrl()
      : undefined;
  let preview: Awaited<ReturnType<typeof previewPublisherArticle>>;
  try {
    preview = await previewPublisherArticle(targetUrl, {
      proxyBaseUrl,
      cssSelector,
      removeSelector,
      ...(auth.options ?? {}),
    });
  } catch (error) {
    const rawMessage =
      error instanceof Error
        ? error.message
        : 'Could not extract readable preview content from the publisher page.';
    const safeMessage = redactUrlCredentials(
      redactSecrets(rawMessage, auth.secrets),
    );
    return Response.json(
      {
        error:
          safeMessage ||
          'Could not extract readable preview content from the publisher page.',
      },
      { status: 422 },
    );
  }
  if (!preview) {
    return Response.json(
      {
        error:
          'Could not extract readable preview content from the publisher page.',
      },
      { status: 422 },
    );
  }

  return Response.json({
    article: {
      id: article.id,
      title: article.title,
      url: redactUrlCredentials(targetUrl),
    },
    title: preview.title || article.title,
    content: preview.content,
    plainTextLength: preview.plainTextLength,
    selectorMatches: preview.selectorMatches,
    removedMatches: preview.removedMatches,
    matchCounts: preview.matchCounts,
    mode: preview.mode,
    usedFallback: preview.usedFallback,
    finalUrl: redactUrlCredentials(preview.finalUrl),
  });
};
