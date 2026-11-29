import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  fetchArticlePublisherContent,
  getArticleCrawlRow,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import {
  enqueueAiProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { refreshRankingAfterProfileMutation } from '#lib/server/ranking-freshness.ts';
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

  let result: Awaited<ReturnType<typeof fetchArticlePublisherContent>>;
  try {
    result = await fetchArticlePublisherContent(article);
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Failed to fetch article from publisher.';
    return Response.json({ error: message }, { status: 502 });
  }

  if (!result) {
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const summaryLength = stripHtmlToText(article.summary).length;
  const existingPlain = stripHtmlToText(article.content);
  const existingLength = Math.max(existingPlain.length, summaryLength);
  const nextPlain = stripHtmlToText(result.content);
  const nextLength = nextPlain.length;
  const trimmedSelector = article.feed_css_selector?.trim() || '';
  const selectorMatched = result.selectorMatched ?? Boolean(trimmedSelector);
  const restoresMissingIds = restoresUserContentIds(
    result.content,
    article.content,
    existingLength,
  );
  const allowShorterRefresh =
    nextLength > 0 &&
    ((selectorMatched && (force || nextPlain !== existingPlain)) ||
      (force && nextLength > summaryLength));

  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowShorterRefresh
  ) {
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      result: { upgraded: false, status: 'unchanged', source: 'manual' },
    });
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  const contentChanged = result.content !== (article.content ?? '');
  const updated = db.transaction(() => {
    const applied = updateArticleExtractedContent(
      params.id,
      {
        content: result.content,
        imageUrl: result.imageUrl,
        expectedContent: article.content,
        resetAiMetadata: contentChanged,
      },
      db,
    );
    if (!applied) return false;
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      result: { upgraded: contentChanged, source: 'manual' },
      recordIfMissing: true,
    });
    if (contentChanged) {
      refreshRankingAfterProfileMutation(params.id);
      if (isAiProcessingConfigured()) {
        enqueueAiProcess(params.id);
      }
    }
    return true;
  })();
  if (!updated) {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  wakePoller();
  return Response.json({ content: result.content });
};
