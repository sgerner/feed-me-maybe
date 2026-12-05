import type { RequestHandler } from './$types';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  previewPublisherArticle,
  validateCssSelector,
} from '#lib/server/archive.ts';
import { readSchemaTolerantFeedPublisherAuth } from '#lib/server/feed/article-crawl.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { redactUrlCredentials } from '#lib/server/opml.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

type PreviewArticleRow = {
  id: string;
  title: string;
  url: string;
  external_url: string | null;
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
  const feed = db
    .prepare(
      'SELECT id, use_proxy, css_selector, remove_selector FROM feeds WHERE id = ?',
    )
    .get(params.id) as
    | {
        id: string;
        use_proxy: number;
        css_selector: string | null;
        remove_selector: string | null;
      }
    | undefined;
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  let cssSelector = (feed.css_selector ?? '').trim();
  if (body.css_selector !== undefined) {
    if (body.css_selector !== null && typeof body.css_selector !== 'string') {
      return Response.json(
        {
          error: 'css_selector must be a string or null',
          field: 'css_selector',
        },
        { status: 400 },
      );
    }
    const validation = validateCssSelector(body.css_selector ?? '');
    if (!validation.valid) {
      return Response.json(
        { error: validation.error, field: 'css_selector' },
        { status: 400 },
      );
    }
    cssSelector = validation.normalized;
  }

  let removeSelector = (feed.remove_selector ?? '').trim();
  if (body.remove_selector !== undefined) {
    if (
      body.remove_selector !== null &&
      typeof body.remove_selector !== 'string'
    ) {
      return Response.json(
        {
          error: 'remove_selector must be a string or null',
          field: 'remove_selector',
        },
        { status: 400 },
      );
    }
    const validation = validateCssSelector(body.remove_selector ?? '');
    if (!validation.valid) {
      return Response.json(
        { error: validation.error, field: 'remove_selector' },
        { status: 400 },
      );
    }
    removeSelector = validation.normalized;
  }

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
    if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '') {
      if (typeof rawUrl !== 'string') {
        return Response.json(
          { error: 'url must be a string', field: 'url' },
          { status: 400 },
        );
      }
      const trimmedUrl = rawUrl.trim();
      if (
        trimmedUrl !== article.url &&
        trimmedUrl !== (article.external_url || '').trim()
      ) {
        return Response.json(
          {
            error: 'Preview URL must belong to a stored article of this feed',
            field: 'url',
          },
          { status: 400 },
        );
      }
    }
  } else if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '') {
    if (typeof rawUrl !== 'string') {
      return Response.json(
        { error: 'url must be a string', field: 'url' },
        { status: 400 },
      );
    }
    const trimmedUrl = rawUrl.trim();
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
      .get(params.id, trimmedUrl, trimmedUrl) as PreviewArticleRow | undefined;
    if (!article) {
      return Response.json(
        {
          error: 'Preview URL must belong to a stored article of this feed',
          field: 'url',
        },
        { status: 400 },
      );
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

  const targetUrl = (article.external_url || '').trim() || article.url;
  if (!targetUrl) {
    return Response.json(
      { error: 'Selected article has no publisher URL.' },
      { status: 422 },
    );
  }

  const auth = readSchemaTolerantFeedPublisherAuth(db, params.id, targetUrl);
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
