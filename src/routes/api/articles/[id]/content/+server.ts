import type { RequestHandler } from './$types';
import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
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
import { wakePoller } from '#lib/server/poller.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

async function parseOptionalForceBody(
  request: Request | undefined,
): Promise<{ ok: true; force: boolean } | { ok: false; error: string }> {
  if (!request) return { ok: true, force: false };
  const raw = await request.text();
  if (!raw.trim()) return { ok: true, force: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid request body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Invalid request body' };
  }
  return {
    ok: true,
    force: (parsed as { force?: unknown }).force === true,
  };
}

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const bodyResult = await parseOptionalForceBody(request);
  if (!bodyResult.ok) {
    return Response.json({ error: bodyResult.error }, { status: 400 });
  }
  const { force } = bodyResult;

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const now = Date.now();
  const runFetch = () => fetchArticlePublisherContent(article);
  const { value: result, failure } =
    'withPublisherFetchDiagnostics' in archiveModule &&
    typeof archiveModule.withPublisherFetchDiagnostics === 'function'
      ? await archiveModule.withPublisherFetchDiagnostics(runFetch, { now })
      : {
          value: await runFetch(),
          failure: undefined,
        };

  if (!result) {
    if (failure?.retryable === true) {
      settleArticleCrawlJob(params.id, 'failed', {
        feedId: article.feed_id,
        recordIfMissing: true,
        now,
        errorMessage:
          failure.error ||
          'The publisher did not return readable article text.',
        retryable: true,
        httpStatus: failure.httpStatus,
        retryAt: failure.retryAt,
        result: { upgraded: false, status: 'failed', source: 'manual' },
      });
    }
    return Response.json(
      {
        error:
          failure?.error ||
          'The publisher did not return readable article text.',
        ...(failure?.retryable ? { retryable: true } : {}),
        ...(failure?.httpStatus !== undefined
          ? { httpStatus: failure.httpStatus }
          : {}),
        ...(failure?.retryAt !== undefined ? { retryAt: failure.retryAt } : {}),
      },
      { status: failure?.retryable ? 502 : 422 },
    );
  }

  const existingPlain = stripHtmlToText(article.content);
  const summaryPlain = stripHtmlToText(article.summary);
  const existingLength = Math.max(existingPlain.length, summaryPlain.length);
  const nextPlain = stripHtmlToText(result.content);
  const nextLength = nextPlain.length;

  const restoresMissingIds = restoresUserContentIds(
    result.content,
    article.content,
    existingLength,
  );
  const allowShorterReplacement = Boolean(
    (result.selectorMatched && (force || nextPlain !== existingPlain)) ||
    (force &&
      nextLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
      nextLength > summaryPlain.length &&
      nextPlain !== existingPlain),
  );
  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowShorterReplacement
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

  const commitNow = Date.now();
  const queueAi = isAiProcessingConfigured();
  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) return { status: 'not_found' as const };

      if (
        fresh.content !== article.content &&
        fresh.body_origin === 'crawled' &&
        !force &&
        stripHtmlToText(fresh.content).length >= nextLength
      ) {
        return {
          status: 'concurrent_upgrade' as const,
          content: fresh.content || '',
          imageUrl: fresh.image_url || '',
        };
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
          now: commitNow,
          expectedContent: article.content,
          clearJev: shouldRefreshRanking,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale:
            promptChanged && (!fresh.hidden || Boolean(fresh.saved)),
        },
        db,
      );
      if (!applied) return { status: 'conflict' as const };

      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';

      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        now: commitNow,
        recordIfMissing: true,
        result: { upgraded: true, status: 'upgraded', source: 'manual' },
      });
      updateHeuristicScore(params.id);
      refreshCombinedScore(params.id);

      if (shouldRefreshRanking) {
        markArticleForRankingRefresh(params.id, undefined, commitNow);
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
          now: commitNow,
          interactive: true,
        });
      }
      return {
        status: 'updated' as const,
        feedId: fresh.feed_id,
        content: result.content,
        imageUrl: nextImageUrl,
        shouldWake: shouldRefreshRanking || shouldQueueAi,
      };
    })
    .immediate();

  if (txResult.status === 'not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (txResult.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (txResult.status === 'concurrent_upgrade') {
    return Response.json({
      content: txResult.content,
      imageUrl: txResult.imageUrl,
    });
  }

  broadcast('article_updated', {
    articleId: params.id,
    feedId: txResult.feedId,
    status: 'upgraded',
    upgraded: true,
    content: txResult.content,
    imageUrl: txResult.imageUrl,
  });
  if (txResult.shouldWake) {
    wakePoller();
  }
  return Response.json({
    content: txResult.content,
    imageUrl: txResult.imageUrl,
  });
};
