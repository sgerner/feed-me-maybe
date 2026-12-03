import { getAiConfigRevision } from '#lib/server/ai/config-revision.ts';
import {
  isArticleEligibleForAiEnrichment,
  settlePendingAiMetadataIfIneligible,
} from '#lib/server/ai/eligibility.ts';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
import { recordDisabledAiPromptDivergence } from '#lib/server/ai/prompt-snapshots.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { ProviderHttpError } from '#lib/server/ai/provider-error.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasArticleBodyOriginColumn,
  hasStoredArticleBody,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { SafeFetchError } from '#lib/server/network.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import {
  getRankingFeedbackRevision,
  markArticleForRankingRefresh,
} from '#lib/server/ranking-freshness.ts';
import {
  countUserContentIds,
  restoresUserContentIds,
  sanitizeHtml,
} from '#lib/utils/format.ts';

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
      retryable?: boolean;
      retryAt?: number;
      httpStatus?: number;
      ssrfBlocked?: boolean;
    };

export type ArticleContentUpgradeSource =
  'background_crawl' | 'crawl' | 'app_open' | 'manual' | 'archive';

export type ContentUpgradeOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      bodyReplaced: boolean;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      bodyReplaced: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: false;
    }
  | {
      status: 'skipped';
      upgraded: false;
      bodyReplaced: false;
      reason: string;
      queuedWork: false;
    }
  | {
      status: 'conflict';
      upgraded: false;
      bodyReplaced: false;
      queuedWork: false;
    };

export type CommitArticleContentUpgradeOutcome = ContentUpgradeOutcome;

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  title: string | null;
  author: string | null;
  categories: string | null;
  url: string;
  external_url: string | null;
  summary: string | null;
  content: string | null;
  body_origin?: string | null;
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  thumbs_up: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  ai_analysis_status: string | null;
};

export { hasArticleBodyOriginColumn };

export function hasStoredFullArticleText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
}): boolean {
  const rawContent = typeof article.content === 'string' ? article.content : '';
  if (!hasStoredArticleBody(rawContent) || isStoredGarbageText(rawContent)) {
    return false;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: rawContent,
  });
  return origin === 'full' || origin === 'crawled';
}

export function shouldExtractArticleFullText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
  saved?: unknown;
  feed_css_selector?: unknown;
}): boolean {
  const rawContent = typeof article.content === 'string' ? article.content : '';
  if (
    article.saved &&
    hasStoredArticleBody(rawContent) &&
    !isStoredGarbageText(rawContent)
  ) {
    return false;
  }
  if (!hasStoredArticleBody(rawContent) || isStoredGarbageText(rawContent)) {
    return true;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: rawContent,
  });
  const cssSelector =
    typeof article.feed_css_selector === 'string'
      ? article.feed_css_selector
      : null;
  return shouldCrawlArticleBody(origin, cssSelector);
}

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  const bodyOriginExpr = hasArticleBodyOriginColumn(db)
    ? 'a.body_origin'
    : "'' AS body_origin";
  return db
    .prepare(
      `
        SELECT a.id, a.feed_id, a.title, a.author, a.categories,
               a.url, a.external_url, a.summary, a.content,
               ${bodyOriginExpr},
               a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
               a.thumbs_up, a.cleared_at,
               f.enabled AS feed_enabled,
               f.use_proxy AS feed_use_proxy,
               f.fetch_full_text AS feed_fetch_full_text,
               f.css_selector AS feed_css_selector,
               am.analysis_status AS ai_analysis_status
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as ArticleCrawlRow | undefined;
}

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  interactive?: boolean,
  force?: boolean,
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (!interactive && !force) {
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
    if (Boolean(row.saved) && hasStoredArticleBody(row.content)) {
      return { status: 'skipped', upgraded: false, reason: 'saved_article' };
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
): Promise<{
  title: string;
  content: string;
  imageUrl?: string;
  selectorMatched?: boolean;
} | null> {
  const targetUrl = getArticlePublisherTargetUrl(row);
  if (!targetUrl) return null;
  const proxyBaseUrl = row.feed_use_proxy
    ? getConfiguredProxyBaseUrl()
    : undefined;
  const cssSelector = row.feed_css_selector?.trim() || undefined;
  const extracted = await archiveModule.fetchPublisherArticle(
    targetUrl,
    proxyBaseUrl,
    cssSelector,
  );
  return extracted && hasStoredArticleBody(extracted.content)
    ? extracted
    : null;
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

  const bodyOriginClause = hasArticleBodyOriginColumn(db)
    ? "body_origin = 'crawled',"
    : '';

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                ${bodyOriginClause}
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
                ${bodyOriginClause}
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
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') = ?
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
      `,
    ).run(articleId);
  }

  return true;
}

function isStoredGarbageText(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    return (
      typeof archiveModule.isGarbageContent === 'function' &&
      archiveModule.isGarbageContent(value)
    );
  } catch {
    return false;
  }
}

export function getStoredPlainTextLength(
  content: string | null | undefined,
  summary: string | null | undefined,
): number {
  const contentLength = isStoredGarbageText(content)
    ? 0
    : stripHtml(content || '').length;
  const summaryLength = isStoredGarbageText(summary)
    ? 0
    : stripHtml(summary || '').length;
  return Math.max(contentLength, summaryLength);
}

export function applyArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    archiveUrl?: string | null;
    force?: boolean;
    source?: ArticleContentUpgradeSource;
    interactive?: boolean;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    expectedCurrentContent?: string | null;
    expectedContent?: string | null;
    allowFootnoteIdRepair?: boolean;
    allowFootnoteIdRestore?: boolean;
    now?: number;
  },
): ContentUpgradeOutcome {
  const db = getDb();
  const queueAi = isAiProcessingConfigured();
  const rankingConfigured = isRankingProviderConfigured();
  const commitNow = options.now ?? Date.now();
  const rawSource =
    options.source ?? (options.interactive ? 'app_open' : 'background_crawl');
  const normalizedSource =
    rawSource === 'crawl' ? 'background_crawl' : rawSource;
  const interactive =
    options.interactive ?? normalizedSource !== 'background_crawl';
  const settleCrawl = options.settleCrawl ?? interactive;
  const recordCrawlIfMissing = options.recordCrawlIfMissing ?? interactive;
  const allowFootnoteRepair =
    options.allowFootnoteIdRepair ??
    options.allowFootnoteIdRestore ??
    interactive;
  const hasExpectedContent =
    'expectedCurrentContent' in options || 'expectedContent' in options;
  const expectedContentValue =
    'expectedCurrentContent' in options
      ? options.expectedCurrentContent
      : options.expectedContent;

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);

      if (!fresh) {
        return {
          outcome: {
            status: 'skipped',
            upgraded: false,
            bodyReplaced: false,
            reason: 'article_not_found',
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasWakeableRefresh: false,
          feedId: '',
        };
      }

      if (
        hasExpectedContent &&
        (fresh.content ?? null) !== (expectedContentValue ?? null)
      ) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            bodyReplaced: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasWakeableRefresh: false,
          feedId: fresh.feed_id,
        };
      }

      const freshSkip = getCrawlSkipOutcome(
        fresh,
        interactive,
        Boolean(options.force),
      );
      if (freshSkip) {
        return {
          outcome: {
            ...freshSkip,
            bodyReplaced: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasWakeableRefresh: false,
          feedId: fresh.feed_id,
        };
      }

      const baseUrl = getArticlePublisherTargetUrl(fresh) || undefined;
      const archiveBaseUrl = options.archiveUrl?.trim() || undefined;
      const sanitizeBaseUrl = archiveBaseUrl || baseUrl;
      const alternateSameDocUrl =
        archiveBaseUrl && baseUrl ? baseUrl : undefined;
      const sanitizedContent = sanitizeHtml(
        options.content || '',
        sanitizeBaseUrl,
        alternateSameDocUrl,
      );
      const extractedPlainLength = stripHtml(sanitizedContent).length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const addsRichMediaBody =
        !extractedPlainLength &&
        !previousLength &&
        hasStoredArticleBody(sanitizedContent) &&
        !hasStoredArticleBody(fresh.content) &&
        !hasStoredArticleBody(fresh.summary);
      const forcedReplacement =
        Boolean(options.force) &&
        hasStoredArticleBody(sanitizedContent) &&
        !isStoredGarbageText(sanitizedContent) &&
        sanitizedContent !== (fresh.content || '');
      const textUpgraded =
        (extractedPlainLength > previousLength && extractedPlainLength > 0) ||
        addsRichMediaBody ||
        forcedReplacement;
      const restoresMissingIds =
        !textUpgraded &&
        Boolean(allowFootnoteRepair) &&
        extractedPlainLength > 0 &&
        (restoresUserContentIds(sanitizedContent, fresh.content) ||
          (extractedPlainLength === previousLength &&
            stripHtml(sanitizedContent) === stripHtml(fresh.content || '') &&
            countUserContentIds(sanitizedContent) >
              countUserContentIds(fresh.content)));

      if (!textUpgraded && !restoresMissingIds) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            bodyReplaced: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasWakeableRefresh: false,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      // Footnote-ID-only markup repair: update sanitized HTML and settle crawl
      // without invalidating scores or re-queuing AI/Jev work.
      if (!textUpgraded && restoresMissingIds) {
        const updated = updateArticleExtractedContent(
          articleId,
          {
            content: sanitizedContent,
            imageUrl: options.imageUrl,
            now: commitNow,
            ...(hasExpectedContent
              ? { expectedContent: expectedContentValue ?? null }
              : {}),
          },
          db,
        );
        if (!updated) {
          return {
            outcome: {
              status: 'conflict',
              upgraded: false,
              bodyReplaced: false,
              queuedWork: false,
            } satisfies ContentUpgradeOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            hasWakeableRefresh: false,
            feedId: fresh.feed_id,
          };
        }

        if (settleCrawl) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            cssSelector: fresh.feed_css_selector,
            useProxy: fresh.feed_use_proxy,
            recordIfMissing: recordCrawlIfMissing,
            result: {
              upgraded: true,
              bodyReplaced: false,
              status: 'upgraded',
              source: normalizedSource,
            },
            now: commitNow,
          });
        }

        return {
          outcome: {
            status: 'upgraded',
            upgraded: true,
            bodyReplaced: false,
            content: sanitizedContent,
            imageUrl: nextImageUrl,
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasWakeableRefresh: false,
          feedId: fresh.feed_id,
        };
      }

      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        sanitizedContent,
      );
      const preUpgradePromptCandidate = {
        title: fresh.title,
        author: fresh.author,
        categories: fresh.categories,
        summary: fresh.summary,
        content: fresh.content,
      };
      const postUpgradePromptCandidate = {
        title: fresh.title,
        author: fresh.author,
        categories: fresh.categories,
        summary: fresh.summary,
        content: sanitizedContent,
      };
      const promptChanged = !areArticlePromptInputsEquivalent(
        preUpgradePromptCandidate,
        postUpgradePromptCandidate,
      );
      const rankingExcerptChanged = !areRankingExcerptsEquivalent(
        { summary: fresh.summary, content: fresh.content },
        { summary: fresh.summary, content: sanitizedContent },
      );

      if (isVisible) {
        const allowReadScope =
          interactive || !fresh.read || Boolean(fresh.saved);
        const needsAiWorkBeforePref =
          hasAnalysisText &&
          allowReadScope &&
          (fresh.ai_analysis_status !== 'ready' || promptChanged);
        const willClearJevOnUpdate =
          (rankingExcerptChanged && (!fresh.read || Boolean(fresh.saved))) ||
          (queueAi && needsAiWorkBeforePref);

        if (!queueAi && fresh.ai_analysis_status === 'ready' && promptChanged) {
          recordDisabledAiPromptDivergence(
            articleId,
            preUpgradePromptCandidate,
            {
              revision: getAiConfigRevision(db),
              now: commitNow,
              db,
            },
          );
        }

        const updated = updateArticleExtractedContent(
          articleId,
          {
            content: sanitizedContent,
            imageUrl: options.imageUrl,
            now: commitNow,
            clearJev: willClearJevOnUpdate,
            ...(hasExpectedContent
              ? { expectedContent: expectedContentValue ?? null }
              : {}),
          },
          db,
        );
        if (!updated) {
          return {
            outcome: {
              status: 'conflict',
              upgraded: false,
              bodyReplaced: false,
              queuedWork: false,
            } satisfies ContentUpgradeOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            hasWakeableRefresh: false,
            feedId: fresh.feed_id,
          };
        }

        if (settleCrawl) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            cssSelector: fresh.feed_css_selector,
            useProxy: fresh.feed_use_proxy,
            recordIfMissing: recordCrawlIfMissing,
            result: {
              upgraded: true,
              bodyReplaced: true,
              status: 'upgraded',
              source: normalizedSource,
            },
            now: commitNow,
          });
        }

        if (!interactive && !fresh.read && !fresh.saved && !fresh.thumbs_up) {
          applyPreferenceModelToArticle(articleId);
          const refreshed = db
            .prepare(
              'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
            )
            .get(articleId) as
            | { hidden: number; rejected: number; thumbs_down: number }
            | undefined;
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

        const shouldQueueAi =
          queueAi &&
          needsAiWorkBeforePref &&
          isArticleEligibleForAiEnrichment(articleId, { db });

        if (shouldQueueAi) {
          db.prepare(
            `
              UPDATE article_ai_metadata
              SET analysis_status = 'pending',
                  analysis_error = '',
                  processed_at = NULL
              WHERE article_id = ?
            `,
          ).run(articleId);
        }

        updateHeuristicScore(articleId);

        const shouldRefreshRanking =
          isVisible &&
          ((rankingExcerptChanged && (!fresh.read || Boolean(fresh.saved))) ||
            shouldQueueAi);
        const shouldQueueJev =
          shouldRefreshRanking && !interactive && !shouldQueueAi;
        let hasWakeableRefresh = false;
        if (shouldRefreshRanking && interactive) {
          const currentRevision = getRankingFeedbackRevision();
          markArticleForRankingRefresh(articleId, currentRevision, commitNow);
          db.prepare(
            `UPDATE ranking_refresh_queue
             SET heuristic_revision = ?
             WHERE article_id = ? AND requested_revision = ?`,
          ).run(currentRevision, articleId, currentRevision);
          hasWakeableRefresh = rankingConfigured;
        }

        return {
          outcome: {
            status: 'upgraded',
            upgraded: true,
            bodyReplaced: true,
            content: sanitizedContent,
            imageUrl: nextImageUrl,
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi,
          shouldQueueJev,
          hasWakeableRefresh,
          feedId: fresh.feed_id,
        };
      }

      // Hidden or inactive article upgrade (e.g. `hide_on_open` reader upgrade):
      // preserve `jev_score` and `ready` AI metadata, skip `applyPreferenceModelToArticle`,
      // and recompute heuristic + combined scores via `updateHeuristicScore`.
      const updated = updateArticleExtractedContent(
        articleId,
        {
          content: sanitizedContent,
          imageUrl: options.imageUrl,
          now: commitNow,
          ...(hasExpectedContent
            ? { expectedContent: expectedContentValue ?? null }
            : {}),
        },
        db,
      );
      if (!updated) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            bodyReplaced: false,
            queuedWork: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasWakeableRefresh: false,
          feedId: fresh.feed_id,
        };
      }

      if (settleCrawl) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          cssSelector: fresh.feed_css_selector,
          useProxy: fresh.feed_use_proxy,
          recordIfMissing: recordCrawlIfMissing,
          result: {
            upgraded: true,
            bodyReplaced: true,
            status: 'upgraded',
            source: normalizedSource,
          },
          now: commitNow,
        });
      }

      const shouldQueueHiddenInitialAi =
        queueAi &&
        fresh.ai_analysis_status !== 'ready' &&
        hasAnalysisText &&
        isArticleEligibleForAiEnrichment(articleId, { db });

      if (shouldQueueHiddenInitialAi) {
        db.prepare(
          `
            UPDATE article_ai_metadata
            SET analysis_status = 'pending',
                analysis_error = '',
                processed_at = NULL
            WHERE article_id = ? AND analysis_status != 'ready'
          `,
        ).run(articleId);
      }

      updateHeuristicScore(articleId);

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          bodyReplaced: true,
          content: sanitizedContent,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          queuedWork: false,
        } satisfies ContentUpgradeOutcome,
        shouldQueueAi: shouldQueueHiddenInitialAi,
        shouldQueueJev: false,
        hasWakeableRefresh: false,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    let queuedJob = txResult.hasWakeableRefresh;
    if (txResult.shouldQueueAi) {
      queuedJob =
        Boolean(
          enqueueAiProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
          }),
        ) || queuedJob;
    } else if (txResult.shouldQueueJev) {
      queuedJob =
        Boolean(
          enqueueJevProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
          }),
        ) || queuedJob;
    }
    return {
      ...txResult.outcome,
      queuedWork: queuedJob,
    };
  }

  return txResult.outcome;
}

export function commitArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    archiveUrl?: string | null;
    force?: boolean;
    interactive?: boolean;
    source?: ArticleContentUpgradeSource;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    expectedContent?: string | null;
    allowFootnoteIdRestore?: boolean;
    now?: number;
  },
): CommitArticleContentUpgradeOutcome {
  return applyArticleContentUpgrade(articleId, options);
}

function classifyPublisherFetchFailure(
  error: unknown,
): Extract<ArticleCrawlOutcome, { status: 'failed' }> {
  if (error instanceof ProviderHttpError) {
    const retryable = error.status === 429 || error.status >= 500;
    return {
      status: 'failed',
      upgraded: false,
      error: error.message || `Publisher returned HTTP ${error.status}`,
      retryable,
      httpStatus: error.status,
      ...(typeof error.retryAt === 'number' && Number.isFinite(error.retryAt)
        ? { retryAt: Math.round(error.retryAt) }
        : {}),
    };
  }
  if (error instanceof SafeFetchError) {
    const retryable = error.code === 'dns_failure';
    return {
      status: 'failed',
      upgraded: false,
      error: error.message || 'Publisher fetch blocked by network policy',
      retryable,
      ssrfBlocked: !retryable,
    };
  }
  const errObj = error && typeof error === 'object' ? error : null;
  const retryable =
    errObj && 'retryable' in errObj
      ? Boolean((errObj as { retryable?: unknown }).retryable)
      : false;
  const retryAt =
    errObj &&
    'retryAt' in errObj &&
    typeof (errObj as { retryAt?: unknown }).retryAt === 'number'
      ? Math.round((errObj as { retryAt: number }).retryAt)
      : undefined;
  const httpStatus =
    errObj &&
    'httpStatus' in errObj &&
    typeof (errObj as { httpStatus?: unknown }).httpStatus === 'number'
      ? (errObj as { httpStatus: number }).httpStatus
      : undefined;
  return {
    status: 'failed',
    upgraded: false,
    error:
      error instanceof Error && error.message
        ? error.message
        : 'Failed to extract full text from publisher',
    ...(retryable ? { retryable: true } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    force?: boolean;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    source?: ArticleContentUpgradeSource;
    now?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(
    initial,
    options.interactive,
    options.force,
  );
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

  let extracted: Awaited<ReturnType<typeof fetchArticlePublisherContent>>;
  let capturedFailure: archiveModule.PublisherFetchFailure | null = null;
  let captureFn: typeof archiveModule.capturePublisherFetchFailure | undefined;
  try {
    if (typeof archiveModule.capturePublisherFetchFailure === 'function') {
      captureFn = archiveModule.capturePublisherFetchFailure;
    }
  } catch {
    captureFn = undefined;
  }
  try {
    let invokedCaptureCallback = false;
    if (captureFn) {
      const captured = await captureFn(() => {
        invokedCaptureCallback = true;
        return fetchArticlePublisherContent(initial);
      });
      if (invokedCaptureCallback && captured && typeof captured === 'object') {
        extracted = captured.value;
        capturedFailure = captured.failure ?? null;
      } else if (!invokedCaptureCallback) {
        extracted = await fetchArticlePublisherContent(initial);
      } else {
        extracted = null;
      }
    } else {
      extracted = await fetchArticlePublisherContent(initial);
    }
  } catch (error) {
    return classifyPublisherFetchFailure(error);
  }
  if (!extracted) {
    if (capturedFailure) {
      return {
        status: 'failed',
        upgraded: false,
        error: capturedFailure.error,
        ...(capturedFailure.retryable ? { retryable: true } : {}),
        ...(capturedFailure.retryAt !== undefined
          ? { retryAt: Math.round(capturedFailure.retryAt) }
          : {}),
        ...(capturedFailure.httpStatus !== undefined
          ? { httpStatus: capturedFailure.httpStatus }
          : {}),
        ...(capturedFailure.ssrfBlocked ? { ssrfBlocked: true } : {}),
      };
    }
    return {
      status: 'failed',
      upgraded: false,
      error: 'Failed to extract full text from publisher',
    };
  }

  const committed = applyArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    force: Boolean(options.force),
    interactive: options.interactive,
    source:
      options.source ?? (options.interactive ? 'app_open' : 'background_crawl'),
    settleCrawl: options.settleCrawl ?? Boolean(options.interactive),
    recordCrawlIfMissing:
      options.recordCrawlIfMissing ?? Boolean(options.interactive),
    allowFootnoteIdRepair: Boolean(options.interactive),
    now: options.now,
  });

  if (committed.status === 'upgraded') {
    return {
      status: 'upgraded',
      upgraded: true,
      content: committed.content,
      imageUrl: committed.imageUrl,
      extractedLength: committed.extractedLength,
      previousLength: committed.previousLength,
    };
  }
  if (committed.status === 'unchanged') {
    return {
      status: 'unchanged',
      upgraded: false,
      content: committed.content,
      imageUrl: committed.imageUrl,
      extractedLength: committed.extractedLength,
      previousLength: committed.previousLength,
    };
  }
  return {
    status: 'skipped',
    upgraded: false,
    reason: committed.status === 'skipped' ? committed.reason : 'conflict',
  };
}
