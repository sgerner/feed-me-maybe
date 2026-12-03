import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
  MIN_MINI_SELECTOR_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  broadcastArticleCrawlUpdate,
  fetchArticlePublisherContentWithDiagnostics,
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

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  let force = false;
  if (request) {
    const contentLength = Number(request.headers?.get('content-length') || 0);
    const contentType = request.headers?.get('content-type') || '';
    if (contentLength > 0 || contentType.includes('application/json')) {
      const body = await readJsonObject(request);
      force = body?.force === true;
    }
  }

  const { value: result, failure } =
    await fetchArticlePublisherContentWithDiagnostics(article);
  if (!result) {
    const freshAfterFailure = getArticleCrawlRow(params.id, db);
    if (
      freshAfterFailure &&
      freshAfterFailure.content &&
      stripHtmlToText(freshAfterFailure.content).length >
        Math.max(
          stripHtmlToText(article.content).length,
          stripHtmlToText(article.summary).length,
        )
    ) {
      return Response.json({
        content: freshAfterFailure.content,
        ...(freshAfterFailure.image_url
          ? { imageUrl: freshAfterFailure.image_url }
          : {}),
      });
    }
    if (failure?.retryable) {
      return Response.json(
        {
          error:
            failure.error ||
            'Publisher temporarily unavailable. Try again shortly.',
        },
        { status: 502 },
      );
    }
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const existingContentText = stripHtmlToText(article.content);
  const existingSummaryText = stripHtmlToText(article.summary);
  const nextText = stripHtmlToText(result.content);
  const existingLength = Math.max(
    existingContentText.length,
    existingSummaryText.length,
  );
  const nextLength = nextText.length;
  const restoresMissingIds = restoresUserContentIds(
    result.content,
    article.content,
    existingLength,
  );
  const hasCustomSelector = Boolean(article.feed_css_selector?.trim());
  const minAcceptedLength =
    force && result.selectorMatched
      ? MIN_MINI_SELECTOR_TEXT_LENGTH
      : MIN_EXTRACTED_ARTICLE_TEXT_LENGTH;

  if (
    hasCustomSelector &&
    !restoresMissingIds &&
    nextLength < minAcceptedLength
  ) {
    if (!force && existingLength > 0 && nextLength <= existingLength) {
      const alreadyHasFullBody =
        existingContentText.length > existingSummaryText.length &&
        nextText === existingContentText;
      if (!alreadyHasFullBody) {
        return Response.json(
          {
            error:
              'Extracted text was shorter than the feed summary. Check the feed CSS selector or try again.',
            alreadyFullText: false,
          },
          { status: 422 },
        );
      }
    }
    return Response.json(
      {
        error:
          'The configured CSS selector matched too little article text. Check the selector or try again.',
        alreadyFullText: false,
      },
      { status: 422 },
    );
  }

  const allowShorterSelectorRefresh =
    Boolean(
      force &&
      result.selectorMatched &&
      nextLength >= MIN_MINI_SELECTOR_TEXT_LENGTH &&
      nextText !== existingContentText,
    ) ||
    Boolean(
      force &&
      nextLength >= MIN_EXTRACTED_ARTICLE_TEXT_LENGTH &&
      nextLength > existingSummaryText.length &&
      nextText !== existingContentText,
    );

  const alreadyHasFullBody =
    existingContentText.length > existingSummaryText.length &&
    nextText === existingContentText;
  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowShorterSelectorRefresh
  ) {
    if (hasCustomSelector && !alreadyHasFullBody) {
      return Response.json(
        {
          error:
            'Extracted text was shorter than the feed summary. Check the feed CSS selector or try again.',
          alreadyFullText: false,
        },
        { status: 422 },
      );
    }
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
  const settled = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) return null;

      if (fresh.content !== article.content) {
        const freshText = stripHtmlToText(fresh.content);
        if (
          !allowShorterSelectorRefresh &&
          freshText.length >= nextLength &&
          !restoresUserContentIds(
            result.content,
            fresh.content,
            freshText.length,
          )
        ) {
          settleArticleCrawlJob(params.id, 'completed', {
            feedId: fresh.feed_id,
            now,
            recordIfMissing: true,
            result: { upgraded: false, status: 'unchanged', source: 'manual' },
          });
          return {
            content: fresh.content || result.content,
            imageUrl: fresh.image_url || result.imageUrl || null,
            upgraded: false,
            shouldWake: false,
            feedId: fresh.feed_id,
          };
        }
      }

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
      const keepReadyAi =
        fresh.ai_analysis_status === 'ready' && !promptChanged;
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
          preferIncomingImage: allowShorterSelectorRefresh,
          now,
          expectedContent: fresh.content,
          clearJev: shouldRefreshRanking,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale:
            promptChanged && (!fresh.hidden || Boolean(fresh.saved)),
        },
        db,
      );
      if (!applied) return false;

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
      const nextImageUrl = allowShorterSelectorRefresh
        ? result.imageUrl || fresh.image_url || null
        : fresh.image_url || result.imageUrl || null;
      return {
        content: result.content,
        imageUrl: nextImageUrl,
        upgraded: true,
        shouldWake: shouldRefreshRanking || shouldQueueAi,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (settled === null) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (settled === false) {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }

  if (settled.upgraded) {
    broadcastArticleCrawlUpdate({
      articleId: params.id,
      feedId: settled.feedId,
      crawlStatus: 'completed',
      upgraded: true,
      content: settled.content,
      imageUrl: settled.imageUrl,
    });
  }
  if (settled.shouldWake) {
    wakePoller();
  }
  return Response.json({
    content: settled.content,
    ...(settled.imageUrl ? { imageUrl: settled.imageUrl } : {}),
  });
};
