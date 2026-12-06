import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  broadcastArticleUpdated,
  fetchArticlePublisherOutcome,
  getArticleCrawlRow,
  readReaderVisibleAiSummary,
} from '#lib/server/feed/article-crawl.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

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
      return Response.json({
        content: resolvedContent,
        ...(resolvedImageUrl ? { imageUrl: resolvedImageUrl } : {}),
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
  });
  if (outcome.queuedWork) {
    wakePoller();
  }
  return Response.json({
    content: outcome.content,
    ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    ai_summary: readReaderVisibleAiSummary(params.id, db),
  });
};
