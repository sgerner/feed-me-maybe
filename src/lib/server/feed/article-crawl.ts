import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  hasExplicitArticleHide,
  hasPreferenceModelAutoHide,
  settlePendingAiMetadataIfIneligible,
} from '#lib/server/ai/eligibility.ts';
import { deleteAnalyzedPromptSnapshot } from '#lib/server/ai/prompt-snapshots.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';

export type ArticleCrawlOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
    }
  | {
      status: 'failed';
      upgraded: false;
      error: string;
    };

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  title: string | null;
  author: string | null;
  categories: string | null;
  summary: string | null;
  content: string | null;
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
         a.categories, a.summary, a.content,
         a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
         a.cleared_at,
         f.enabled AS feed_enabled,
         f.use_proxy AS feed_use_proxy,
         f.fetch_full_text AS feed_fetch_full_text,
         f.css_selector AS feed_css_selector
  FROM articles a
  JOIN feeds f ON f.id = a.feed_id
  WHERE a.id = ?
`;

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  return db.prepare(ARTICLE_CRAWL_SELECT_SQL).get(articleId) as
    ArticleCrawlRow | undefined;
}

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  interactive?: boolean,
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (!interactive) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (
      row.cleared_at != null ||
      row.hidden ||
      row.rejected ||
      row.thumbs_down
    ) {
      return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
    }
  }
  return null;
}

export function getArticlePublisherTargetUrl(
  row: Pick<ArticleCrawlRow, 'url' | 'external_url'>,
): string {
  return (row.external_url || '').trim() || row.url;
}

export async function fetchArticlePublisherContent(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  >,
): Promise<{ title: string; content: string; imageUrl?: string } | null> {
  const targetUrl = getArticlePublisherTargetUrl(row);
  if (!targetUrl) return null;
  const proxyBaseUrl = row.feed_use_proxy
    ? getConfiguredProxyBaseUrl()
    : undefined;
  const cssSelector = row.feed_css_selector?.trim() || undefined;
  const extracted = await fetchPublisherArticle(
    targetUrl,
    proxyBaseUrl,
    cssSelector,
  );
  return extracted?.content?.trim() ? extracted : null;
}

export function updateArticleExtractedContent(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    now?: number;
    clearJev?: boolean;
    expectedContent?: string | null;
    resetAiMetadata?: boolean;
    markAiMetadataStale?: boolean;
  },
  db = getDb(),
): boolean {
  const commitNow = options.now ?? Date.now();
  const hasExpectedContent = 'expectedContent' in options;
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const params = hasExpectedContent
    ? [
        options.content,
        options.imageUrl || null,
        commitNow,
        articleId,
        options.expectedContent ?? null,
      ]
    : [options.content, options.imageUrl || null, commitNow, articleId];

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET content = ?,
                image_url = COALESCE(NULLIF(image_url, ''), ?),
                updated_at = ?
            ${whereClause}
          `,
    )
    .run(...params);

  if (!update.changes) return false;

  if (options.clearJev) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status IN ('completed', 'failed')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
      `,
    ).run(articleId);
  }

  if (options.resetAiMetadata) {
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_status = 'pending',
            analysis_error = '',
            processed_at = NULL
        WHERE article_id = ?
          AND analysis_status IN ('failed', 'skipped')
      `,
    ).run(articleId);
  }
  if (options.markAiMetadataStale) {
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_error = '',
            processed_at = NULL
        WHERE article_id = ? AND analysis_status = 'ready'
      `,
    ).run(articleId);
  }

  return true;
}

function getStoredPlainTextLength(
  content: string | null | undefined,
  summary: string | null | undefined,
): number {
  return Math.max(
    stripHtml(content || '').length,
    stripHtml(summary || '').length,
  );
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    now?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options.interactive);
  if (initialSkip || !initial) {
    return (
      initialSkip ?? {
        status: 'skipped',
        upgraded: false,
        reason: 'article_not_found',
      }
    );
  }

  if (!getArticlePublisherTargetUrl(initial)) {
    return {
      status: 'failed',
      upgraded: false,
      error: 'Article has no publisher URL',
    };
  }

  const extracted = await fetchArticlePublisherContent(initial);
  if (!extracted) {
    return {
      status: 'failed',
      upgraded: false,
      error: 'Failed to extract full text from publisher',
    };
  }

  const extractedPlainLength = stripHtml(extracted.content).length;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, options.interactive);
      if (freshSkip || !fresh) {
        return {
          outcome: (freshSkip ?? {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
          }) satisfies ArticleCrawlOutcome,
          shouldQueueScoring: false,
          needsAiAnalysis: false,
          rankingChanged: false,
          feedId: fresh?.feed_id ?? initial.feed_id,
          summary: fresh?.summary ?? null,
        };
      }

      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      if (extractedPlainLength <= previousLength) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
          } satisfies ArticleCrawlOutcome,
          shouldQueueScoring: false,
          needsAiAnalysis: false,
          rankingChanged: false,
          feedId: fresh.feed_id,
          summary: fresh.summary,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || extracted.imageUrl?.trim() || '';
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
      const rankingChanged = !areRankingExcerptsEquivalent(
        { summary: fresh.summary, content: fresh.content },
        { summary: fresh.summary, content: extracted.content },
      );
      const existingAiMeta = db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(articleId) as
        { analysis_status: string; processed_at: number | null } | undefined;
      const hasReadyAi = existingAiMeta?.analysis_status === 'ready';
      const hasSettledReadyAi =
        hasReadyAi && existingAiMeta?.processed_at != null;
      const needsAiAnalysis = promptChanged || !hasSettledReadyAi;
      const isBackgroundReadUnsavedArchive =
        !options.interactive && Boolean(fresh.read) && !fresh.saved;

      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const canQueueHiddenInteractiveAi =
        Boolean(options.interactive) &&
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        Boolean(fresh.hidden) &&
        !fresh.rejected &&
        !fresh.thumbs_down &&
        !hasExplicitArticleHide(articleId, db) &&
        (Boolean(fresh.saved) ||
          (!hasReadyAi && !hasPreferenceModelAutoHide(articleId, db)));
      const canEnrichAi =
        (isVisible && !isBackgroundReadUnsavedArchive) ||
        canQueueHiddenInteractiveAi;

      if (promptChanged && canEnrichAi) {
        deleteAnalyzedPromptSnapshot(articleId, db, commitNow);
      }

      updateArticleExtractedContent(
        articleId,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          now: commitNow,
          clearJev:
            rankingChanged && isVisible && !isBackgroundReadUnsavedArchive,
          resetAiMetadata: queueAi && needsAiAnalysis && canEnrichAi,
          markAiMetadataStale:
            promptChanged &&
            hasReadyAi &&
            ((isVisible && !isBackgroundReadUnsavedArchive) ||
              (canQueueHiddenInteractiveAi && Boolean(fresh.saved))),
        },
        db,
      );

      if (!options.interactive && isVisible && !fresh.read && !fresh.saved) {
        applyPreferenceModelToArticle(articleId);
        const refreshed = db
          .prepare(
            'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
          )
          .get(articleId) as
          { hidden: number; rejected: number; thumbs_down: number } | undefined;
        isVisible =
          Boolean(refreshed) &&
          !refreshed?.hidden &&
          !refreshed?.rejected &&
          !refreshed?.thumbs_down;
        if (!isVisible) {
          settlePendingAiMetadataIfIneligible(
            articleId,
            'Skipped because article was auto-hidden by preference model',
            { now: commitNow, db },
          );
        }
      }

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          content: extracted.content,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
        } satisfies ArticleCrawlOutcome,
        shouldQueueScoring: isVisible && !isBackgroundReadUnsavedArchive,
        shouldQueueHiddenInteractiveAi: canQueueHiddenInteractiveAi,
        needsAiAnalysis,
        rankingChanged,
        feedId: fresh.feed_id,
        summary: fresh.summary,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    if (
      queueAi &&
      txResult.needsAiAnalysis &&
      (txResult.shouldQueueScoring ||
        txResult.shouldQueueHiddenInteractiveAi) &&
      hasArticleAnalysisText(txResult.summary, txResult.outcome.content)
    ) {
      enqueueAiProcess(articleId, { feedId: txResult.feedId, now: commitNow });
    } else if (txResult.shouldQueueScoring && txResult.rankingChanged) {
      enqueueJevProcess(articleId, { feedId: txResult.feedId, now: commitNow });
    }
  }

  return txResult.outcome;
}
