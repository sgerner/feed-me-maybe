import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { MIN_EXTRACTED_ARTICLE_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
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
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

export const POST: RequestHandler = async ({ locals, params }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const result = await fetchArticlePublisherContent(article);
  if (!result) {
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const existingContentText = stripHtmlToText(article.content);
  const existingSummaryText = stripHtmlToText(article.summary);
  const nextText = stripHtmlToText(result.content);
  const existingLength = Math.max(
    existingContentText.length,
    existingSummaryText.length,
  );
  const nextLength = nextText.length;
  const restoresMissingIds = restoresUserContentIds(
    result.content,
    article.content,
    existingLength,
  );
  const hasCustomSelector = Boolean(article.feed_css_selector?.trim());
  const alreadyHasFullBody =
    existingContentText.length > existingSummaryText.length &&
    nextText === existingContentText;
  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds
  ) {
    if (hasCustomSelector && !alreadyHasFullBody) {
      return Response.json(
        {
          error:
            'Extracted text was shorter than the feed summary. Check the feed CSS selector or try again.',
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

  if (
    hasCustomSelector &&
    !restoresMissingIds &&
    nextLength < MIN_EXTRACTED_ARTICLE_TEXT_LENGTH
  ) {
    return Response.json(
      {
        error:
          'The configured CSS selector matched too little article text. Check the selector or try again.',
        alreadyFullText: false,
      },
      { status: 422 },
    );
  }

  const updated = db.transaction(() => {
    const applied = updateArticleExtractedContent(
      params.id,
      {
        content: result.content,
        imageUrl: result.imageUrl,
        expectedContent: article.content,
        resetAiMetadata: true,
      },
      db,
    );
    if (!applied) return false;
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      result: { upgraded: true, source: 'manual' },
    });
    refreshRankingAfterProfileMutation(params.id);
    if (isAiProcessingConfigured()) {
      enqueueAiProcess(params.id);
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
