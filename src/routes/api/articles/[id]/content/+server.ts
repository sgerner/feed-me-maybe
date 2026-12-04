import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  fetchArticlePublisherContent,
  getArticleCrawlRow,
  readReaderVisibleAiSummary,
} from '#lib/server/feed/article-crawl.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = request ? await readJsonObject(request) : null;
  const force = body?.force === true;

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

  const outcome = applyArticleContentUpgrade(params.id, {
    content: result.content,
    imageUrl: result.imageUrl,
    source: 'manual',
    expectedCurrentContent: article.content,
    allowFootnoteIdRepair: true,
    ...(force ? { force: true } : {}),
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
    ai_summary: readReaderVisibleAiSummary(params.id, db),
  });
};
