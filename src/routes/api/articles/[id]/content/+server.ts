import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { commitArticleContentUpgrade } from '#lib/server/feed/article-crawl.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { wakePoller } from '#lib/server/poller.ts';

export const POST: RequestHandler = async ({ locals, params }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = db
    .prepare(
      `
    SELECT a.feed_id, a.url, a.external_url, a.content, a.summary, f.use_proxy, f.css_selector
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE a.id = ?
  `,
    )
    .get(params.id) as
    | {
        feed_id: string;
        url: string;
        external_url: string | null;
        content: string | null;
        summary: string | null;
        use_proxy: number;
        css_selector: string | null;
      }
    | undefined;
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const result = await fetchPublisherArticle(
    article.external_url || article.url,
    article.use_proxy ? getConfiguredProxyBaseUrl() : undefined,
    article.css_selector || undefined,
  );
  if (!result?.content) {
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const plainText = (content: string | null | undefined) =>
    stripHtml(content || '');
  const textLength = (content: string | null | undefined) =>
    plainText(content).length;
  const existingLength = Math.max(
    textLength(article.content),
    textLength(article.summary),
  );
  const nextLength = textLength(result.content);
  const countUserContentIds = (html: string | null | undefined) =>
    (html?.match(/\bid="user-content-/gi) ?? []).length;
  const restoresMissingIds =
    nextLength === existingLength &&
    plainText(result.content) === plainText(article.content) &&
    countUserContentIds(result.content) > countUserContentIds(article.content);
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

  const outcome = commitArticleContentUpgrade(params.id, {
    content: result.content,
    imageUrl: result.imageUrl ?? null,
    interactive: true,
    source: 'manual',
    settleCrawl: true,
    expectedContent: article.content,
    allowFootnoteIdRestore: true,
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
  return Response.json({ content: result.content });
};
