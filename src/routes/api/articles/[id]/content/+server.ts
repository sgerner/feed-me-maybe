import type { RequestHandler } from './$types';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasStoredSensitiveFeedCredentials,
  inspectStoredFeedSecrets,
  isSameHttpOrigin,
} from '#lib/server/feed-auth.ts';
import {
  applyArticleContentUpgrade,
  broadcastArticleUpdated,
  fetchArticlePublisherOutcome,
  getArticleCrawlRow,
  hasNonEmptyArticleBody,
  readReaderVisibleAiSummary,
  readSchemaTolerantFeedPublisherAuth,
  resolveArticlePublisherTargetUrl,
  updateArticleArchiveSnapshot,
} from '#lib/server/feed/article-crawl.ts';
import {
  hasStoredFullArticleBody,
  resolveArticleBodyOrigin,
} from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { estimateReadingTimeMinutes } from '#lib/server/reading-time.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  renderContent,
  sanitizeHtml,
  stripHtmlToText,
} from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export const GET: RequestHandler = async ({ locals, params }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const baseUrl =
    article.url?.trim() ||
    article.external_url?.trim() ||
    article.feed_url?.trim() ||
    undefined;
  const bodyOrigin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
  });
  const sanitizedContent = renderContent(article.content, baseUrl);
  const hasSanitizedContent = hasNonEmptyArticleBody(sanitizedContent);
  const content = hasSanitizedContent
    ? sanitizedContent
    : renderContent(article.summary, baseUrl);
  const hasFullBody =
    hasSanitizedContent &&
    hasStoredFullArticleBody({
      bodyOrigin: article.body_origin,
      summary: article.summary,
      content: article.content,
      resolvedOrigin: bodyOrigin,
    });

  return Response.json({
    content,
    hasFullBody,
    bodyOrigin,
  });
};

export const POST: RequestHandler = async ({
  locals,
  params,
  request,
  url,
}) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  let force =
    url?.searchParams.get('force') === '1' ||
    url?.searchParams.get('force') === 'true';
  const rawQueryMode = url?.searchParams.get('mode');
  if (
    rawQueryMode !== null &&
    rawQueryMode !== undefined &&
    rawQueryMode !== 'app' &&
    rawQueryMode !== 'archive'
  ) {
    return Response.json(
      { error: "mode must be 'app' or 'archive'" },
      { status: 400 },
    );
  }
  let mode: 'app' | 'archive' = rawQueryMode === 'archive' ? 'archive' : 'app';
  if (request) {
    const contentLength = request.headers.get('content-length');
    const contentType = request.headers.get('content-type') || '';
    if (
      (contentLength && contentLength !== '0') ||
      contentType.includes('application/json')
    ) {
      const body = await readJsonObject(request);
      if (body && body.force !== undefined) {
        if (typeof body.force !== 'boolean') {
          return Response.json(
            { error: 'force must be a boolean' },
            { status: 400 },
          );
        }
        if (body.force) force = true;
      }
      if (body && body.mode !== undefined) {
        if (body.mode !== 'app' && body.mode !== 'archive') {
          return Response.json(
            { error: "mode must be 'app' or 'archive'" },
            { status: 400 },
          );
        }
        mode = body.mode;
      }
    }
  }

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const initialLength = Math.max(
    stripHtmlToText(article.content).length,
    stripHtmlToText(article.summary).length,
  );
  const hasCustomSelector = Boolean(
    article.feed_css_selector?.trim() || article.feed_remove_selector?.trim(),
  );

  if (mode === 'archive') {
    if (!force && hasNonEmptyArticleBody(article.archive_content)) {
      const storedArchiveTitle = article.archive_title?.trim() || '';
      const storedArchiveUrl = article.archive_url?.trim() || '';
      const storedImageUrl = article.image_url?.trim() || '';
      return Response.json({
        content: article.archive_content,
        archiveContent: article.archive_content,
        ...(storedArchiveTitle ? { archiveTitle: storedArchiveTitle } : {}),
        ...(storedImageUrl ? { imageUrl: storedImageUrl } : {}),
        ...(storedArchiveUrl ? { archiveUrl: storedArchiveUrl } : {}),
        ai_summary: readReaderVisibleAiSummary(params.id, db),
      });
    }

    const resolvedTarget = resolveArticlePublisherTargetUrl(article);
    if (!resolvedTarget.ok) {
      return Response.json({ error: resolvedTarget.error }, { status: 422 });
    }
    const targetUrl = resolvedTarget.url;

    const rowSecrets = inspectStoredFeedSecrets({
      auth_password: article.feed_auth_password,
      cookie_header: article.feed_cookie_header,
      custom_headers: article.feed_custom_headers,
    });
    const authCheck = article.feed_id
      ? readSchemaTolerantFeedPublisherAuth(db, article.feed_id, targetUrl)
      : undefined;
    const unreadableError =
      rowSecrets.unreadableError || authCheck?.unreadableError;
    if (unreadableError) {
      return Response.json(
        { error: unreadableError, retryable: true },
        { status: 502 },
      );
    }

    const rowHasStoredCredentials = hasStoredSensitiveFeedCredentials({
      auth_username: article.feed_auth_username,
      auth_password: article.feed_auth_password,
      cookie_header: article.feed_cookie_header,
      custom_headers: article.feed_custom_headers,
    });
    const hasSensitiveCredentials = Boolean(
      rowHasStoredCredentials ||
      authCheck?.hasStoredCredentials ||
      (rowHasStoredCredentials &&
        (!article.feed_url || isSameHttpOrigin(targetUrl, article.feed_url))),
    );
    const proxyBaseUrl =
      article.feed_use_proxy && !hasSensitiveCredentials
        ? getConfiguredProxyBaseUrl()
        : undefined;
    const cssSelector = article.feed_css_selector?.trim() || undefined;
    const removeSelector = article.feed_remove_selector?.trim() || undefined;
    const archived = removeSelector
      ? await archiveModule.fetchArchivedArticle(
          targetUrl,
          article.title || 'Archived Article',
          proxyBaseUrl,
          cssSelector,
          { removeSelector },
        )
      : await archiveModule.fetchArchivedArticle(
          targetUrl,
          article.title || 'Archived Article',
          proxyBaseUrl,
          ...(cssSelector ? [cssSelector] : []),
        );

    if (
      !archived ||
      !archived.content.trim() ||
      archiveModule.isGarbageContent(archived.content)
    ) {
      return Response.json(
        {
          error: hasCustomSelector
            ? 'Configured CSS selector did not return readable archived text. Check the feed’s CSS selector rule.'
            : 'No archived snapshot with readable article text was available.',
        },
        { status: 422 },
      );
    }

    const sanitizedArchivedContent = sanitizeHtml(
      archived.content,
      archived.archiveUrl || targetUrl,
      targetUrl,
    );
    if (!hasNonEmptyArticleBody(sanitizedArchivedContent)) {
      return Response.json(
        {
          error: hasCustomSelector
            ? 'Configured CSS selector did not return readable archived text. Check the feed’s CSS selector rule.'
            : 'No archived snapshot with readable article text was available.',
        },
        { status: 422 },
      );
    }

    const nextArchiveTitle = archived.title?.trim() || article.title || '';
    const nextArchiveUrl = archived.archiveUrl?.trim() || '';
    const saved = updateArticleArchiveSnapshot(
      params.id,
      {
        content: sanitizedArchivedContent,
        title: nextArchiveTitle,
        archiveUrl: nextArchiveUrl,
        imageUrl: archived.imageUrl,
      },
      db,
    );
    if (!saved) {
      return Response.json({ error: 'Article not found' }, { status: 404 });
    }

    const resolvedImageUrl =
      article.image_url?.trim() || archived.imageUrl?.trim() || '';
    return Response.json({
      content: sanitizedArchivedContent,
      archiveContent: sanitizedArchivedContent,
      ...(nextArchiveTitle ? { archiveTitle: nextArchiveTitle } : {}),
      ...(resolvedImageUrl ? { imageUrl: resolvedImageUrl } : {}),
      ...(nextArchiveUrl ? { archiveUrl: nextArchiveUrl } : {}),
      ai_summary: readReaderVisibleAiSummary(params.id, db),
    });
  }

  const { extracted, failure } = await fetchArticlePublisherOutcome(article);
  if (!extracted || !extracted.content.trim()) {
    const freshAfterEmpty = getArticleCrawlRow(params.id, db);
    if (
      freshAfterEmpty?.content &&
      stripHtmlToText(freshAfterEmpty.content).length > initialLength
    ) {
      return Response.json({
        content: freshAfterEmpty.content,
        ...(freshAfterEmpty.image_url
          ? { imageUrl: freshAfterEmpty.image_url }
          : {}),
        ai_summary: readReaderVisibleAiSummary(params.id, db),
      });
    }

    if (failure?.retryable === true && failure.error) {
      const failedAt = Date.now();
      settleArticleCrawlJob(params.id, 'failed', {
        feedId: article.feed_id,
        recordIfMissing: true,
        now: failedAt,
        errorMessage: failure.error,
        result: {
          upgraded: false,
          status: 'failed',
          source: 'manual',
          retryable: true,
          permanent: false,
          cooldownUntil: Math.max(
            failedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
            failure.retryAt ?? 0,
          ),
          ...(failure.retryAt !== undefined
            ? { retryAt: failure.retryAt }
            : {}),
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
        },
      });
      return Response.json(
        {
          error: failure.error,
          retryable: true,
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
          ...(failure.retryAt !== undefined
            ? { retryAt: failure.retryAt }
            : {}),
        },
        { status: 502 },
      );
    }

    return Response.json(
      {
        error:
          failure?.error ||
          (hasCustomSelector
            ? 'Configured CSS selector did not return readable article text. Check the feed’s CSS selector rule.'
            : 'The publisher did not return readable article text.'),
      },
      { status: 422 },
    );
  }

  const outcome = applyArticleContentUpgrade(params.id, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    source: 'manual',
    allowFootnoteIdRepair: true,
    ...(force ? { force: true } : {}),
    ...(extracted.selectorMatched ? { selectorMatched: true } : {}),
    ...(extracted.removedSelectorMatched
      ? { removedSelectorMatched: true }
      : {}),
  });

  if (outcome.status === 'skipped') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (outcome.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (outcome.status === 'unchanged') {
    const freshAfterUnchanged = getArticleCrawlRow(params.id, db);
    const coalescedConcurrentUpgrade =
      freshAfterUnchanged?.body_origin === 'crawled' &&
      (freshAfterUnchanged.content || '') !== (article.content || '');
    if (
      coalescedConcurrentUpgrade ||
      (outcome.content &&
        stripHtmlToText(outcome.content).length > initialLength)
    ) {
      const resolvedContent =
        freshAfterUnchanged?.content || outcome.content || '';
      const resolvedImageUrl =
        freshAfterUnchanged?.image_url || outcome.imageUrl;
      const resolvedReadingTime =
        freshAfterUnchanged?.reading_time_minutes ??
        estimateReadingTimeMinutes(
          resolvedContent,
          freshAfterUnchanged?.body_origin ?? 'crawled',
        );
      return Response.json({
        content: resolvedContent,
        ...(resolvedImageUrl ? { imageUrl: resolvedImageUrl } : {}),
        reading_time_minutes: resolvedReadingTime,
        ai_summary: readReaderVisibleAiSummary(params.id, db),
      });
    }
    const origin = resolveArticleBodyOrigin({
      bodyOrigin: freshAfterUnchanged?.body_origin ?? article.body_origin,
      summary: freshAfterUnchanged?.summary ?? article.summary,
      content: freshAfterUnchanged?.content ?? article.content,
    });
    if (hasCustomSelector && (origin === 'empty' || origin === 'summary')) {
      return Response.json(
        {
          error:
            'Configured CSS selector did not return more text than the feed summary. Check the feed’s CSS selector rule.',
          alreadyFullText: false,
        },
        { status: 422 },
      );
    }
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  const readingTimeMinutes = estimateReadingTimeMinutes(
    outcome.content,
    'crawled',
  );
  broadcastArticleUpdated({
    articleId: params.id,
    feedId: outcome.feedId || article.feed_id,
    status: 'upgraded',
    upgraded: true,
    ...(outcome.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
      ? { content: outcome.content }
      : {}),
    ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    bodyOrigin: 'crawled',
    readingTimeMinutes,
  });
  if (outcome.queuedWork) {
    wakePoller();
  }
  return Response.json({
    content: outcome.content,
    ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    reading_time_minutes: readingTimeMinutes,
    ai_summary: readReaderVisibleAiSummary(params.id, db),
  });
};
