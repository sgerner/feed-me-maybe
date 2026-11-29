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
      if (body) {
        if (body.force !== undefined) {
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
  }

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
  const hasActiveSelectors = Boolean(
    article.feed_css_selector?.trim() || article.feed_remove_selector?.trim(),
  );
  const allowsShorterReplacement =
    nextLength > 0 && (force || hasActiveSelectors);
  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowsShorterReplacement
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
