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
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

export const POST: RequestHandler = async ({ locals, params }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  let result: Awaited<ReturnType<typeof fetchArticlePublisherContent>>;
  try {
    result = await fetchArticlePublisherContent(article);
  } catch {
    result = null;
  }
  if (!result) {
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const existingLength = Math.max(
    stripHtmlToText(article.content).length,
    stripHtmlToText(article.summary).length,
  );
  const nextLength = stripHtmlToText(result.content).length;
  const restoresMissingIds = restoresUserContentIds(
    result.content,
    article.content,
    existingLength,
  );
  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds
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
      recordIfMissing: true,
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
