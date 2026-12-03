import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  fetchArticlePublisherContent,
  getArticleCrawlRow,
} from '#lib/server/feed/article-crawl.ts';
import { wakePoller } from '#lib/server/poller.ts';

function readReadyAiSummary(
  db: ReturnType<typeof getDb>,
  articleId: string,
): string | null {
  const row = db
    .prepare(
      "SELECT summary FROM article_ai_metadata WHERE article_id = ? AND analysis_status = 'ready'",
    )
    .get(articleId) as { summary: string | null } | undefined;
  return row?.summary ?? null;
}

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
    ai_summary: readReadyAiSummary(db, params.id),
  });
};
