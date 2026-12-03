import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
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
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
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

  const now = Date.now();
  const queueAi = isAiProcessingConfigured();
  const txOutcome = db.transaction(() => {
    const fresh = getArticleCrawlRow(params.id, db);
    if (!fresh) return { applied: false, shouldWake: false };

    const isRead = Boolean(fresh.read);
    const isVisible =
      Boolean(fresh.feed_enabled) &&
      fresh.cleared_at == null &&
      !fresh.hidden &&
      !fresh.rejected &&
      !fresh.thumbs_down;
    const aiEligible = isArticleEligibleForInteractiveAi(params.id, db);
    const promptChanged = !areArticlePromptInputsEquivalent(
      {
        title: fresh.title,
        author: fresh.author,
        categories: fresh.categories,
        summary: fresh.summary,
        content: fresh.content,
      },
      {
        title: fresh.title,
        author: fresh.author,
        categories: fresh.categories,
        summary: fresh.summary,
        content: result.content,
      },
    );
    const rankingExcerptChanged = !areRankingExcerptsEquivalent(
      fresh.content,
      result.content,
    );
    const keepReadyAi = fresh.ai_analysis_status === 'ready' && !promptChanged;
    const hasAnalysisText = hasArticleAnalysisText(
      fresh.summary,
      result.content,
    );
    const shouldQueueAi =
      aiEligible && queueAi && hasAnalysisText && !keepReadyAi;
    const shouldRefreshRanking =
      !isRead && isVisible && (rankingExcerptChanged || shouldQueueAi);

    const applied = updateArticleExtractedContent(
      params.id,
      {
        content: result.content,
        imageUrl: result.imageUrl,
        now,
        expectedContent: article.content,
        clearJev: shouldRefreshRanking,
        deleteQueuedJevJobs: Boolean(fresh.hidden),
        markReadyAiStale:
          promptChanged && (!fresh.hidden || Boolean(fresh.saved)),
      },
      db,
    );
    if (!applied) return { applied: false, shouldWake: false };

    settleArticleCrawlJob(params.id, 'completed', {
      feedId: fresh.feed_id,
      now,
      recordIfMissing: true,
      result: { upgraded: true, status: 'upgraded', source: 'manual' },
    });
    updateHeuristicScore(params.id);
    refreshCombinedScore(params.id);

    if (shouldRefreshRanking) {
      markArticleForRankingRefresh(params.id, undefined, now);
    }
    if (shouldQueueAi) {
      db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending',
             analysis_error = '',
             processed_at = NULL
         WHERE article_id = ?
           AND analysis_status IN ('failed', 'skipped')`,
      ).run(params.id);
      enqueueAiProcess(params.id, {
        feedId: fresh.feed_id,
        now,
        interactive: true,
      });
    }
    return {
      applied: true,
      shouldWake: shouldRefreshRanking || shouldQueueAi,
    };
  })();
  if (!txOutcome.applied) {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (txOutcome.shouldWake) {
    wakePoller();
  }
  return Response.json({ content: result.content });
};
