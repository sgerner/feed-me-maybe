import type { RequestHandler } from './$types';
import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  fetchArticlePublisherOutcome,
  getArticleCrawlRow,
  getStoredPlainTextLength,
} from '#lib/server/feed/article-crawl.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

function readReadyAiSummary(
  db: ReturnType<typeof getDb>,
  articleId: string,
): string | null {
  const readyAi = db
    .prepare(
      "SELECT summary FROM article_ai_metadata WHERE article_id = ? AND analysis_status = 'ready'",
    )
    .get(articleId) as { summary: string | null } | undefined;
  return readyAi?.summary ?? null;
}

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

  const initialLength = getStoredPlainTextLength(
    article.content,
    article.summary,
  );
  const hasCustomSelector = Boolean(article.feed_css_selector?.trim());

  const { extracted, failure } = await fetchArticlePublisherOutcome(article);
  if (!extracted || !extracted.content.trim()) {
    const freshAfterEmpty = getArticleCrawlRow(params.id, db);
    if (
      freshAfterEmpty?.content &&
      stripHtmlToText(freshAfterEmpty.content).length > initialLength
    ) {
      return Response.json({
        content: freshAfterEmpty.content,
        ai_summary: readReadyAiSummary(db, params.id),
        ...(freshAfterEmpty.image_url
          ? { imageUrl: freshAfterEmpty.image_url }
          : {}),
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

  const selectorMatched = Boolean(extracted.selectorMatched);
  const removedSelectorMatched = Boolean(extracted.removedSelectorMatched);
  const nextPlain = stripHtmlToText(extracted.content);
  const nextLength = nextPlain.length;

  const fresh = getArticleCrawlRow(params.id, db);
  if (!fresh) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const freshContentPlain = stripHtmlToText(fresh.content);
  const freshSummaryPlain = stripHtmlToText(fresh.summary);
  const freshExistingLength = getStoredPlainTextLength(
    fresh.content,
    fresh.summary,
  );
  const restoresMissingIds = restoresUserContentIds(
    extracted.content,
    fresh.content,
    freshExistingLength,
  );
  const hasActiveSelectors = Boolean(
    fresh.feed_css_selector?.trim() || fresh.feed_remove_selector?.trim(),
  );
  const allowShorterRefresh =
    nextLength > 0 &&
    (((selectorMatched || removedSelectorMatched) &&
      (force || nextPlain !== freshContentPlain)) ||
      ((force || hasActiveSelectors) &&
        nextLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
        (!freshSummaryPlain.length || nextLength > freshSummaryPlain.length) &&
        nextPlain !== freshContentPlain));

  if (
    freshExistingLength > 0 &&
    nextLength <= freshExistingLength &&
    !restoresMissingIds &&
    !allowShorterRefresh
  ) {
    if (fresh.content && freshContentPlain.length > initialLength) {
      return Response.json({
        content: fresh.content,
        ai_summary: readReadyAiSummary(db, params.id),
        ...(fresh.image_url ? { imageUrl: fresh.image_url } : {}),
      });
    }
    const origin = resolveArticleBodyOrigin({
      bodyOrigin: fresh.body_origin,
      summary: fresh.summary,
      content: fresh.content,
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

  const outcome = applyArticleContentUpgrade(params.id, {
    content: extracted.content,
    imageUrl: extracted.imageUrl ?? null,
    force: force || allowShorterRefresh,
    selectorMatched,
    removedSelectorMatched,
    interactive: true,
    source: 'manual',
    settleCrawl: true,
    recordCrawlIfMissing: true,
    expectedCurrentContent: fresh.content,
    allowFootnoteIdRepair: true,
    broadcast: true,
  });
  if (outcome.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (outcome.status === 'skipped' && outcome.reason === 'article_not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (!outcome.upgraded) {
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }
  if (outcome.queuedWork) {
    wakePoller();
  }
  return Response.json({
    content: outcome.content,
    ai_summary: readReadyAiSummary(db, params.id),
    ...(extracted.imageUrl ? { imageUrl: extracted.imageUrl } : {}),
  });
};
