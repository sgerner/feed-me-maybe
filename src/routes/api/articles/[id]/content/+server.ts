import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  commitArticleContentUpgrade,
  fetchArticlePublisherContent,
  getArticleCrawlRow,
} from '#lib/server/feed/article-crawl.ts';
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

  const outcome = commitArticleContentUpgrade(
    params.id,
    {
      content: result.content,
      imageUrl: result.imageUrl,
      expectedContent: article.content,
      allowFootnoteIdRestore: true,
      interactive: true,
      source: 'manual',
      settleCrawl: true,
      recordCrawlIfMissing: true,
    },
    db,
  );
  if (outcome.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (outcome.status !== 'upgraded') {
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
  return Response.json({ content: outcome.content });
};
