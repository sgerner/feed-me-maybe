import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  MIN_SHORTER_SELECTOR_EXTRACTION_CHARS,
  applyArticleContentUpgrade,
  fetchArticlePublisherOutcome,
  getArticleCrawlRow,
  getStoredPlainTextLength,
} from '#lib/server/feed/article-crawl.ts';
import {
  DEFAULT_RETRY_BASE_MS,
  enqueueArticleCrawl,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = request ? await readJsonObject(request) : null;
  const force = body?.force === true;

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const fetchOutcome = await fetchArticlePublisherOutcome(article);
  if (!fetchOutcome.ok) {
    if (fetchOutcome.retryable) {
      const now = Date.now();
      const retrySchedule = fetchOutcome.retryAt ?? now + DEFAULT_RETRY_BASE_MS;
      enqueueArticleCrawl(params.id, {
        feedId: article.feed_id,
        cssSelector: article.feed_css_selector,
        useProxy: Boolean(article.feed_use_proxy),
        ...(force ? { force: true } : {}),
        interactive: true,
        now,
        scheduledAt: retrySchedule,
        retryAt: retrySchedule,
      });
      wakePoller();
      return Response.json(
        {
          error:
            fetchOutcome.error ||
            'The publisher temporarily throttled or failed the request.',
          retryable: true,
          ...(fetchOutcome.httpStatus !== undefined
            ? { httpStatus: fetchOutcome.httpStatus }
            : {}),
          retryAt: retrySchedule,
        },
        { status: 502 },
      );
    }
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const summaryLength = stripHtmlToText(article.summary || '').length;
  const existingLength = getStoredPlainTextLength(
    article.content,
    article.summary,
  );
  const nextLength = stripHtmlToText(fetchOutcome.content).length;
  const allowShorterReplacement =
    (force && (!summaryLength || nextLength > summaryLength)) ||
    (Boolean(fetchOutcome.selectorMatched) &&
      Boolean(article.feed_css_selector?.trim()) &&
      nextLength >= MIN_SHORTER_SELECTOR_EXTRACTION_CHARS &&
      nextLength > summaryLength);
  const restoresMissingIds = restoresUserContentIds(
    fetchOutcome.content,
    article.content,
    existingLength,
  );
  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowShorterReplacement
  ) {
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
    content: fetchOutcome.content,
    imageUrl: fetchOutcome.imageUrl ?? null,
    force: force || allowShorterReplacement,
    selectorMatched: Boolean(fetchOutcome.selectorMatched),
    interactive: true,
    source: 'manual',
    settleCrawl: true,
    recordCrawlIfMissing: true,
    expectedCurrentContent: article.content,
    allowFootnoteIdRepair: true,
  });
  if (outcome.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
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
  const readyAi = db
    .prepare(
      "SELECT summary FROM article_ai_metadata WHERE article_id = ? AND analysis_status = 'ready'",
    )
    .get(params.id) as { summary: string | null } | undefined;
  return Response.json({
    content: outcome.content,
    ai_summary: readyAi?.summary ?? null,
  });
};
