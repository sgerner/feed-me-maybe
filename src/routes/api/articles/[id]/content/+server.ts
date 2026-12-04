import type { RequestHandler } from './$types';
import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  broadcastArticleUpdated,
  fetchArticlePublisherOutcome,
  getArticleCrawlRow,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  enqueueAiProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { updateHeuristicScore } from '#lib/server/preferences.ts';
import {
  getRankingFeedbackRevision,
  markArticleForRankingRefresh,
} from '#lib/server/ranking-freshness.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = request ? await readJsonObject(request) : null;
  const force = body?.force === true;

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const initialLength = Math.max(
    stripHtmlToText(article.content).length,
    stripHtmlToText(article.summary).length,
  );
  const hasCustomSelector = Boolean(article.feed_css_selector?.trim());

  const { extracted, failure } = await fetchArticlePublisherOutcome(article);
  if (!extracted || !extracted.content.trim()) {
    const freshAfterEmpty = getArticleCrawlRow(params.id, db);
    if (
      freshAfterEmpty?.content &&
      stripHtmlToText(freshAfterEmpty.content).length > initialLength
    ) {
      return Response.json({
        content: freshAfterEmpty.content,
        ...(freshAfterEmpty.image_url
          ? { imageUrl: freshAfterEmpty.image_url }
          : {}),
      });
    }

    if (failure?.retryable === true && failure.error) {
      const failedAt = Date.now();
      settleArticleCrawlJob(params.id, 'failed', {
        feedId: article.feed_id,
        recordIfMissing: true,
        now: failedAt,
        errorMessage: failure.error,
        result: {
          upgraded: false,
          status: 'failed',
          source: 'manual',
          retryable: true,
          permanent: false,
          cooldownUntil: Math.max(
            failedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
            failure.retryAt ?? 0,
          ),
          ...(failure.retryAt !== undefined
            ? { retryAt: failure.retryAt }
            : {}),
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
        },
      });
      return Response.json(
        {
          error: failure.error,
          retryable: true,
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
          ...(failure.retryAt !== undefined
            ? { retryAt: failure.retryAt }
            : {}),
        },
        { status: 502 },
      );
    }

    return Response.json(
      {
        error:
          failure?.error ||
          (hasCustomSelector
            ? 'Configured CSS selector did not return readable article text. Check the feed’s CSS selector rule.'
            : 'The publisher did not return readable article text.'),
      },
      { status: 422 },
    );
  }

  const selectorMatched = Boolean(extracted.selectorMatched);
  const nextPlain = stripHtmlToText(extracted.content);
  const nextLength = nextPlain.length;

  const outcome = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) {
        return { kind: 'not_found' as const };
      }

      const freshContentPlain = stripHtmlToText(fresh.content);
      const freshSummaryPlain = stripHtmlToText(fresh.summary);
      const freshExistingLength = Math.max(
        freshContentPlain.length,
        freshSummaryPlain.length,
      );
      const restoresMissingIds = restoresUserContentIds(
        extracted.content,
        fresh.content,
        freshExistingLength,
      );
      const allowShorterRefresh =
        nextLength > 0 &&
        ((selectorMatched && (force || nextPlain !== freshContentPlain)) ||
          (force &&
            nextLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
            nextLength > freshSummaryPlain.length &&
            nextPlain !== freshContentPlain));

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !restoresMissingIds &&
        !allowShorterRefresh
      ) {
        if (fresh.content && freshContentPlain.length > initialLength) {
          return {
            kind: 'concurrent_upgrade' as const,
            content: fresh.content,
            imageUrl: fresh.image_url || undefined,
          };
        }
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: fresh.body_origin,
          summary: fresh.summary,
          content: fresh.content,
        });
        if (hasCustomSelector && (origin === 'empty' || origin === 'summary')) {
          return { kind: 'selector_too_short' as const };
        }
        return { kind: 'already_full_text' as const };
      }

      const existingAi = db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(params.id) as
        { analysis_status: string; processed_at: number | null } | undefined;

      const commitNow = Date.now();
      const queueAi = isAiProcessingConfigured();
      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const preserveUnsavedHiddenReadyAi =
        Boolean(fresh.hidden) &&
        !isSaved &&
        existingAi?.analysis_status === 'ready';
      const aiEligible =
        isArticleEligibleForInteractiveAi(params.id, db) &&
        !preserveUnsavedHiddenReadyAi;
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
          content: extracted.content,
        },
      );
      const rankingExcerptChanged = !areRankingExcerptsEquivalent(
        fresh.content,
        extracted.content,
      );
      const keepReadyAi =
        existingAi?.analysis_status === 'ready' && !promptChanged;
      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        extracted.content,
      );
      const shouldQueueAi =
        aiEligible && queueAi && hasAnalysisText && !keepReadyAi;
      const shouldRefreshRanking =
        !isRead && isVisible && (rankingExcerptChanged || shouldQueueAi);

      const applied = updateArticleExtractedContent(
        params.id,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          now: commitNow,
          expectedContent: fresh.content,
          clearJev: shouldRefreshRanking,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale:
            promptChanged &&
            (!fresh.hidden || isSaved) &&
            !preserveUnsavedHiddenReadyAi,
        },
        db,
      );
      if (!applied) {
        return { kind: 'conflict' as const };
      }

      const settleNow =
        existingAi?.processed_at != null
          ? Math.max(commitNow, Number(existingAi.processed_at) + 1)
          : commitNow;
      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        now: settleNow,
        recordIfMissing: true,
        result: {
          upgraded: true,
          status: 'upgraded',
          source: 'manual',
          ...(selectorMatched ? { selectorMatched: true } : {}),
        },
      });
      updateHeuristicScore(params.id);
      refreshCombinedScore(params.id);

      let queuedRefresh = false;
      if (shouldRefreshRanking) {
        const currentRevision = getRankingFeedbackRevision(db);
        if (
          markArticleForRankingRefresh(params.id, currentRevision, commitNow)
        ) {
          db.prepare(
            `UPDATE ranking_refresh_queue
             SET heuristic_revision = ?
             WHERE article_id = ? AND requested_revision = ?`,
          ).run(currentRevision, params.id, currentRevision);
          queuedRefresh = true;
        }
      }

      let queuedAi = false;
      if (shouldQueueAi) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending',
               analysis_error = '',
               processed_at = NULL
           WHERE article_id = ?
             AND analysis_status IN ('failed', 'skipped')`,
        ).run(params.id);
        if (
          enqueueAiProcess(params.id, {
            feedId: fresh.feed_id,
            now: commitNow,
            interactive: true,
          })
        ) {
          queuedAi = true;
        }
      }
      return {
        kind: 'upgraded' as const,
        feedId: fresh.feed_id,
        imageUrl: extracted.imageUrl || fresh.image_url || undefined,
        shouldWake: queuedRefresh || queuedAi,
      };
    })
    .immediate();

  if (outcome.kind === 'not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (outcome.kind === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (outcome.kind === 'concurrent_upgrade') {
    return Response.json({
      content: outcome.content,
      ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    });
  }
  if (outcome.kind === 'selector_too_short') {
    return Response.json(
      {
        error:
          'Configured CSS selector did not return more text than the feed summary. Check the feed’s CSS selector rule.',
        alreadyFullText: false,
      },
      { status: 422 },
    );
  }
  if (outcome.kind === 'already_full_text') {
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  broadcastArticleUpdated({
    articleId: params.id,
    feedId: outcome.feedId,
    status: 'upgraded',
    upgraded: true,
    ...(extracted.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
      ? { content: extracted.content }
      : {}),
    ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    bodyOrigin: 'crawled',
  });
  if (outcome.shouldWake) {
    wakePoller();
  }
  return Response.json({
    content: extracted.content,
    ...(extracted.imageUrl ? { imageUrl: extracted.imageUrl } : {}),
  });
};
