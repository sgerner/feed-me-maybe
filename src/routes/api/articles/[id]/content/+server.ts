import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { deleteAnalyzedPromptSnapshot } from '#lib/server/ai/prompt-snapshots.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
} from '#lib/server/ai/prompts.ts';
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

  const promptChanged = !areArticlePromptInputsEquivalent(
    {
      title: article.title,
      author: article.author,
      categories: article.categories,
      summary: article.summary,
      content: article.content,
    },
    {
      title: article.title,
      author: article.author,
      categories: article.categories,
      summary: article.summary,
      content: result.content,
    },
  );
  const rankingChanged = !areRankingExcerptsEquivalent(
    { summary: article.summary, content: article.content },
    { summary: article.summary, content: result.content },
  );

  let shouldWakePoller = false;
  const updated = db.transaction(() => {
    const aiConfigured = isAiProcessingConfigured();
    const existingAiMeta = db
      .prepare(
        'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(params.id) as { analysis_status: string } | undefined;
    const hasReadyAi = existingAiMeta?.analysis_status === 'ready';
    const needsAiAnalysis = promptChanged || !hasReadyAi;

    if (promptChanged) {
      deleteAnalyzedPromptSnapshot(params.id, db);
    }

    const applied = updateArticleExtractedContent(
      params.id,
      {
        content: result.content,
        imageUrl: result.imageUrl,
        expectedContent: article.content,
        clearJev: rankingChanged,
        resetAiMetadata: aiConfigured && needsAiAnalysis,
        markAiMetadataStale: !aiConfigured && promptChanged && hasReadyAi,
      },
      db,
    );
    if (!applied) return false;
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      result: { upgraded: true, source: 'manual' },
    });
    if (rankingChanged) {
      refreshRankingAfterProfileMutation(params.id);
      shouldWakePoller = true;
    }
    if (aiConfigured && needsAiAnalysis) {
      enqueueAiProcess(params.id);
      shouldWakePoller = true;
    }
    return true;
  })();
  if (!updated) {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (shouldWakePoller) {
    wakePoller();
  }
  return Response.json({ content: result.content });
};
