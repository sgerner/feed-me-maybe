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
import { broadcast } from '#lib/server/realtime.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export const POST: RequestHandler = async ({ locals, params }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  let result: Awaited<ReturnType<typeof fetchArticlePublisherContent>> = null;
  try {
    result = await fetchArticlePublisherContent(article);
  } catch {
    result = null;
  }

  if (!result) {
    const concurrent = getArticleCrawlRow(params.id, db);
    if (
      concurrent?.content &&
      concurrent.content !== article.content &&
      stripHtmlToText(concurrent.content).length >
        stripHtmlToText(concurrent.summary).length
    ) {
      return Response.json({
        content: concurrent.content,
        ...(concurrent.image_url ? { imageUrl: concurrent.image_url } : {}),
      });
    }
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const nextLength = stripHtmlToText(result.content).length;
  const txOutcome = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) {
        return { status: 'not_found' as const };
      }

      const freshExistingLength = Math.max(
        stripHtmlToText(fresh.content).length,
        stripHtmlToText(fresh.summary).length,
      );
      const freshRestoresMissingIds = restoresUserContentIds(
        result.content,
        fresh.content,
        freshExistingLength,
      );

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !freshRestoresMissingIds
      ) {
        const concurrentUpgraded =
          fresh.content !== article.content &&
          Boolean(fresh.content) &&
          stripHtmlToText(fresh.content).length >
            stripHtmlToText(fresh.summary).length;
        if (concurrentUpgraded && fresh.content) {
          settleArticleCrawlJob(params.id, 'completed', {
            feedId: fresh.feed_id,
            result: { upgraded: true, source: 'concurrent_crawl' },
          });
          return {
            status: 'kept_longer' as const,
            feedId: fresh.feed_id,
            content: fresh.content,
            imageUrl: fresh.image_url || '',
          };
        }
        return { status: 'already_full_text' as const };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';
      updateArticleExtractedContent(
        params.id,
        {
          content: result.content,
          imageUrl: result.imageUrl,
          resetAiMetadata: true,
        },
        db,
      );
      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        result: { upgraded: true, source: 'manual' },
      });
      refreshRankingAfterProfileMutation(params.id);
      if (isAiProcessingConfigured()) {
        enqueueAiProcess(params.id);
      }
      return {
        status: 'upgraded' as const,
        feedId: fresh.feed_id,
        content: result.content,
        imageUrl: nextImageUrl,
      };
    })
    .immediate();

  if (txOutcome.status === 'not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (txOutcome.status === 'already_full_text') {
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  broadcast('article_updated', {
    articleId: params.id,
    feedId: txOutcome.feedId,
    status: 'upgraded',
    upgraded: true,
    ...(txOutcome.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
      ? { content: txOutcome.content }
      : {}),
    ...(txOutcome.imageUrl ? { imageUrl: txOutcome.imageUrl } : {}),
  });
  if (txOutcome.status === 'upgraded') {
    wakePoller();
  }
  return Response.json({
    content: txOutcome.content,
    ...(txOutcome.imageUrl ? { imageUrl: txOutcome.imageUrl } : {}),
  });
};
