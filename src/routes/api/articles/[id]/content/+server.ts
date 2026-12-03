import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasExplicitArticleHide,
  hasPreferenceModelAutoHide,
} from '#lib/server/ai/eligibility.ts';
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
import { updateHeuristicScore } from '#lib/server/preferences.ts';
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
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(params.id) as
      { analysis_status: string; processed_at: number | null } | undefined;
    const hasReadyAi = existingAiMeta?.analysis_status === 'ready';
    const hasSettledReadyAi =
      hasReadyAi && existingAiMeta?.processed_at != null;
    const isVisible =
      Boolean(article.feed_enabled) &&
      article.cleared_at == null &&
      !article.hidden &&
      !article.rejected &&
      !article.thumbs_down;
    const canQueueHiddenInteractiveAi =
      Boolean(article.feed_enabled) &&
      article.cleared_at == null &&
      Boolean(article.hidden) &&
      !article.rejected &&
      !article.thumbs_down &&
      !hasExplicitArticleHide(params.id, db) &&
      (Boolean(article.saved) ||
        (!hasReadyAi && !hasPreferenceModelAutoHide(params.id, db)));
    const canEnrichAi = isVisible || canQueueHiddenInteractiveAi;
    const needsAiAnalysis = promptChanged || !hasSettledReadyAi;

    if (promptChanged && canEnrichAi) {
      deleteAnalyzedPromptSnapshot(params.id, db);
    }

    const applied = updateArticleExtractedContent(
      params.id,
      {
        content: result.content,
        imageUrl: result.imageUrl,
        expectedContent: article.content,
        clearJev: rankingChanged && isVisible,
        resetAiMetadata: aiConfigured && needsAiAnalysis && canEnrichAi,
        markAiMetadataStale:
          promptChanged &&
          hasReadyAi &&
          (isVisible ||
            (canQueueHiddenInteractiveAi && Boolean(article.saved))),
      },
      db,
    );
    if (!applied) return false;
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      recordIfMissing: true,
      result: { upgraded: true, source: 'manual' },
    });
    if (rankingChanged && isVisible) {
      refreshRankingAfterProfileMutation(params.id);
      shouldWakePoller = true;
    } else if (rankingChanged) {
      updateHeuristicScore(params.id);
    }
    if (aiConfigured && needsAiAnalysis && canEnrichAi) {
      if (enqueueAiProcess(params.id, { feedId: article.feed_id })) {
        shouldWakePoller = true;
      }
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
