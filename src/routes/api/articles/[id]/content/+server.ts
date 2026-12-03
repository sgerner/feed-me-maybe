import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  fetchArticlePublisherContent,
  getArticleCrawlRow,
} from '#lib/server/feed/article-crawl.ts';
import { wakePoller } from '#lib/server/poller.ts';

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

  const outcome = applyArticleContentUpgrade(params.id, {
    content: result.content,
    imageUrl: result.imageUrl,
    source: 'manual',
    expectedCurrentContent: article.content,
    allowFootnoteIdRepair: true,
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

  wakePoller();

  const aiRow = db
    .prepare(
      `SELECT summary FROM article_ai_metadata
       WHERE article_id = ? AND analysis_status = 'ready'`,
    )
    .get(params.id) as { summary: string | null } | undefined;

  return Response.json({
    content: outcome.content,
    aiSummary: aiRow?.summary ?? null,
  });
};
