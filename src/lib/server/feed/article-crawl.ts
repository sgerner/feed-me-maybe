import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  fetchPublisherArticle,
  isGarbageContent,
  type PublisherArticleResult,
  type PublisherFetchFailure,
} from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  queueFallbackScoringAfterTerminalCrawl,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { SafeFetchError } from '#lib/server/network.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import {
  getRankingFeedbackRevision,
  markArticleForRankingRefresh,
} from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import {
  countUserContentIds,
  restoresUserContentIds,
  sanitizeHtml,
  stripHtmlToText,
} from '#lib/utils/format.ts';

export type ArticleUpgradeSource =
  'background' | 'background_crawl' | 'app_open' | 'manual' | 'archive';

export type ContentUpgradeSource = ArticleUpgradeSource;

export type ArticleContentCommitOutcome =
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
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: false;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
      queuedWork: false;
    }
  | {
      status: 'conflict';
      upgraded: false;
      queuedWork: false;
    };

export type ContentUpgradeOutcome = ArticleContentCommitOutcome;

export type ArticleCrawlOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      selectorMatched?: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      selectorMatched?: boolean;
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

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  title: string;
  author: string | null;
  categories: string | null;
  summary: string | null;
  content: string | null;
  body_origin: string | null;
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
  ai_analysis_status: string | null;
  ai_summary: string | null;
};

const bodyOriginColumnCache = new WeakMap<object, boolean>();

export function hasArticleBodyOriginColumn(db = getDb()): boolean {
  const cached = bodyOriginColumnCache.get(db);
  if (cached !== undefined) return cached;
  const columns = db.pragma('table_info(articles)') as Array<{ name?: string }>;
  const supported = columns.some((col) => col.name === 'body_origin');
  bodyOriginColumnCache.set(db, supported);
  return supported;
}

export function hasStoredFullArticleText(article: {
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
}): boolean {
  const rawContent = typeof article.content === 'string' ? article.content : '';
  const contentText = stripHtml(rawContent);
  if (!contentText || isGarbageContent(rawContent)) {
    return false;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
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
  if (article.saved && stripHtml(rawContent).length > 0) {
    return false;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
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
        SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
               a.categories, a.summary, a.content,
               ${bodyOriginExpr},
               a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
               a.cleared_at,
               f.enabled AS feed_enabled,
               f.use_proxy AS feed_use_proxy,
               f.fetch_full_text AS feed_fetch_full_text,
               f.css_selector AS feed_css_selector,
               am.analysis_status AS ai_analysis_status,
               am.summary AS ai_summary
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as ArticleCrawlRow | undefined;
}

export function isArticleBlockedForBackgroundCrawl(
  row: Pick<
    ArticleCrawlRow,
    | 'id'
    | 'read'
    | 'saved'
    | 'hidden'
    | 'rejected'
    | 'thumbs_down'
    | 'cleared_at'
  >,
): boolean {
  if (row.cleared_at != null || row.rejected || row.thumbs_down) {
    return true;
  }
  if (!row.hidden || row.saved) {
    return false;
  }
  // `hide_on_open = 'true'` marks read=1 and hidden=1 when opening an article
  // in app mode without an explicit `hide` interaction. Allow those reader-open
  // crawls to finish in the background while still skipping explicitly hidden
  // or unread model-hidden rows.
  if (Boolean(row.read) && !hasExplicitHide(row.id)) {
    return false;
  }
  return true;
}

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  options: { interactive?: boolean; force?: boolean; forceOverwrite?: boolean },
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (
    !options.force &&
    row.saved &&
    (Boolean(options.forceOverwrite) || stripHtml(row.content || '').length > 0)
  ) {
    return { status: 'skipped', upgraded: false, reason: 'article_saved' };
  }
  if (!options.interactive) {
    if (
      !row.feed_enabled ||
      (!row.feed_fetch_full_text && !options.forceOverwrite)
    ) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (isArticleBlockedForBackgroundCrawl(row)) {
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

async function fetchArticlePublisherWithDiagnostics(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & { feed_remove_selector?: string | null },
): Promise<{
  extracted: PublisherArticleResult | null;
  failure: PublisherFetchFailure | null;
}> {
  const targetUrl = getArticlePublisherTargetUrl(row);
  if (!targetUrl) {
    return {
      extracted: null,
      failure: {
        error: 'Article has no publisher URL',
        retryable: false,
        permanent: true,
      },
    };
  }
  const proxyBaseUrl = row.feed_use_proxy
    ? getConfiguredProxyBaseUrl()
    : undefined;
  const cssSelector = row.feed_css_selector?.trim() || undefined;
  const removeSelector = row.feed_remove_selector?.trim() || undefined;
  try {
    const value = removeSelector
      ? await fetchPublisherArticle(
          targetUrl,
          proxyBaseUrl,
          cssSelector,
          removeSelector,
        )
      : await fetchPublisherArticle(targetUrl, proxyBaseUrl, cssSelector);
    if (value && !value.content?.trim()) {
      const retryable = Boolean(value.retryable);
      return {
        extracted: null,
        failure: {
          error: value.error || 'Failed to extract full text from publisher',
          retryable,
          permanent: !retryable,
          ...(value.httpStatus !== undefined
            ? { httpStatus: value.httpStatus }
            : {}),
          ...(value.retryAt !== undefined ? { retryAt: value.retryAt } : {}),
          ...(value.ssrfBlocked ? { ssrfBlocked: true } : {}),
        },
      };
    }
    return { extracted: value, failure: null };
  } catch (err) {
    const retryableFromObj =
      typeof (err as { retryable?: unknown })?.retryable === 'boolean'
        ? Boolean((err as { retryable: boolean }).retryable)
        : err instanceof SafeFetchError
          ? err.code === 'dns_failure'
          : true;
    const httpStatus =
      typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
        ? (err as { httpStatus: number }).httpStatus
        : undefined;
    const retryAt =
      typeof (err as { retryAt?: unknown })?.retryAt === 'number'
        ? (err as { retryAt: number }).retryAt
        : undefined;
    const ssrfBlocked =
      Boolean((err as { ssrfBlocked?: unknown })?.ssrfBlocked) ||
      (err instanceof SafeFetchError &&
        (err.code === 'private_network' ||
          err.code === 'invalid_url' ||
          err.code === 'unsafe_redirect'));
    return {
      extracted: null,
      failure: {
        error:
          err instanceof Error && err.message
            ? err.message
            : 'Publisher request failed',
        retryable: retryableFromObj,
        permanent: !retryableFromObj,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(retryAt !== undefined ? { retryAt } : {}),
        ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
        cause: err,
      },
    };
  }
}

export async function fetchArticlePublisherContent(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & { feed_remove_selector?: string | null },
): Promise<{
  title: string;
  content: string;
  imageUrl?: string;
  selectorMatched?: boolean;
  removedSelectorMatched?: boolean;
} | null> {
  const { extracted } = await fetchArticlePublisherWithDiagnostics(row);
  return extracted?.content?.trim() ? extracted : null;
}

export async function fetchArticlePublisherOutcome(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  > & { feed_remove_selector?: string | null },
): Promise<{
  extracted: PublisherArticleResult | null;
  failure: PublisherFetchFailure | null;
}> {
  return fetchArticlePublisherWithDiagnostics(row);
}

export function broadcastArticleUpdated(payload: {
  articleId: string;
  feedId?: string | null;
  status: 'upgraded' | 'unchanged' | 'failed';
  upgraded: boolean;
  content?: string;
  imageUrl?: string;
  bodyOrigin?: string;
  error?: string;
  retryable?: boolean;
}): void {
  broadcast('article_updated', payload);
}

export function updateArticleExtractedContent(
  articleId: string,
  options: {
    content: string;
    title?: string | null;
    imageUrl?: string | null;
    now?: number;
    clearJev?: boolean;
    deleteJevJobs?: boolean;
    deleteQueuedJevJobs?: boolean;
    expectedContent?: string | null;
    markReadyAiStale?: boolean;
  },
  db = getDb(),
): boolean {
  const commitNow = options.now ?? Date.now();
  const hasExpectedContent = 'expectedContent' in options;
  const hasTitleUpdate =
    typeof options.title === 'string' && options.title.trim().length > 0;
  const titleSetClause = hasTitleUpdate ? 'title = ?,\n                ' : '';
  const bodyOriginSetClause = hasArticleBodyOriginColumn(db)
    ? "body_origin = 'crawled',\n                "
    : '';
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const baseParams: Array<string | number | null> = [options.content];
  if (hasTitleUpdate) {
    baseParams.push(options.title!.trim());
  }
  baseParams.push(options.imageUrl || null, commitNow, articleId);
  if (hasExpectedContent) {
    baseParams.push(options.expectedContent ?? null);
  }

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                ${titleSetClause}${bodyOriginSetClause}image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET content = ?,
                ${titleSetClause}${bodyOriginSetClause}image_url = COALESCE(NULLIF(image_url, ''), ?),
                updated_at = ?
            ${whereClause}
          `,
    )
    .run(...baseParams);

  if (!update.changes) return false;

  if (
    options.clearJev ||
    options.deleteJevJobs ||
    options.deleteQueuedJevJobs
  ) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status != 'processing'
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') = ?
      `,
    ).run(articleId);
  }

  if (options.markReadyAiStale) {
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_error = '',
            processed_at = NULL
        WHERE article_id = ?
          AND analysis_status = 'ready'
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

export type CommitArticleContentUpgradeOptions = {
  content: string;
  title?: string | null;
  imageUrl?: string | null;
  expectedContent?: string | null;
  expectedCurrentContent?: string | null;
  allowFootnoteIdRestore?: boolean;
  allowFootnoteIdRepair?: boolean;
  interactive?: boolean;
  source?: ArticleUpgradeSource;
  settleCrawl?: boolean;
  recordCrawlIfMissing?: boolean;
  now?: number;
};

export function commitArticleContentUpgrade(
  articleId: string,
  options: CommitArticleContentUpgradeOptions,
  db = getDb(),
): ArticleContentCommitOutcome {
  const commitNow = options.now ?? Date.now();
  const isBackgroundSource =
    options.source === 'background' || options.source === 'background_crawl';
  const interactive =
    options.interactive ??
    (options.source !== undefined ? !isBackgroundSource : false);
  const source: ArticleUpgradeSource =
    options.source ?? (interactive ? 'app_open' : 'background');
  const hasExpectedContent =
    'expectedContent' in options || 'expectedCurrentContent' in options;
  const expectedContentValue =
    'expectedContent' in options
      ? options.expectedContent
      : options.expectedCurrentContent;
  const allowFootnoteRestore = Boolean(
    options.allowFootnoteIdRestore || options.allowFootnoteIdRepair,
  );

  return db
    .transaction((): ArticleContentCommitOutcome => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, {
        interactive,
        force: interactive,
      });
      if (freshSkip || !fresh) {
        return {
          status: 'skipped',
          upgraded: false,
          reason: freshSkip?.reason ?? 'article_not_found',
          queuedWork: false,
        };
      }

      const baseUrl = getArticlePublisherTargetUrl(fresh) || '';
      const sanitizedContent = options.content
        ? sanitizeHtml(options.content, baseUrl)
        : '';
      const extractedPlainText = stripHtml(sanitizedContent);
      const extractedPlainLength = extractedPlainText.length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const nextTitle = options.title?.trim() || fresh.title;
      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      if (extractedPlainLength <= previousLength) {
        const existingUiLength = Math.max(
          stripHtmlToText(fresh.content).length,
          stripHtmlToText(fresh.summary).length,
        );
        const canApplyMarkupOnly =
          (allowFootnoteRestore &&
            (restoresUserContentIds(
              sanitizedContent,
              fresh.content,
              existingUiLength,
            ) ||
              (extractedPlainLength === previousLength &&
                previousLength > 0 &&
                extractedPlainText === stripHtml(fresh.content || '') &&
                countUserContentIds(sanitizedContent) >
                  countUserContentIds(fresh.content)))) ||
          (previousLength === 0 &&
            sanitizedContent.trim().length > 0 &&
            !(fresh.content || '').trim());

        if (!canApplyMarkupOnly) {
          return {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          };
        }

        const markupPromptChanged = !areArticlePromptInputsEquivalent(
          {
            title: fresh.title,
            author: fresh.author,
            categories: fresh.categories,
            summary: fresh.summary,
            content: fresh.content,
          },
          {
            title: nextTitle,
            author: fresh.author,
            categories: fresh.categories,
            summary: fresh.summary,
            content: sanitizedContent,
          },
        );
        const isSaved = Boolean(fresh.saved);
        const preserveUnsavedHiddenReadyAi =
          Boolean(fresh.hidden) &&
          !isSaved &&
          fresh.ai_analysis_status === 'ready';
        const applied = updateArticleExtractedContent(
          articleId,
          {
            content: sanitizedContent,
            title: options.title,
            imageUrl: options.imageUrl,
            now: commitNow,
            deleteJevJobs: Boolean(fresh.hidden),
            markReadyAiStale:
              markupPromptChanged &&
              (!fresh.hidden || isSaved) &&
              !preserveUnsavedHiddenReadyAi,
            ...(hasExpectedContent
              ? { expectedContent: expectedContentValue ?? null }
              : {}),
          },
          db,
        );
        if (!applied) {
          return { status: 'conflict', upgraded: false, queuedWork: false };
        }

        if (options.settleCrawl) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: options.recordCrawlIfMissing !== false,
            now: commitNow,
            result: {
              upgraded: markupPromptChanged,
              status: markupPromptChanged ? 'upgraded' : 'unchanged',
              source,
            },
          });
        }

        let queuedMarkupAi = false;
        if (nextTitle !== fresh.title) {
          updateHeuristicScore(articleId);
          refreshCombinedScore(articleId);
        }
        if (
          markupPromptChanged &&
          isAiProcessingConfigured() &&
          hasArticleAnalysisText(fresh.summary, sanitizedContent) &&
          isArticleEligibleForInteractiveAi(articleId, db) &&
          !preserveUnsavedHiddenReadyAi
        ) {
          db.prepare(
            `UPDATE article_ai_metadata
             SET analysis_status = 'pending',
                 analysis_error = '',
                 processed_at = NULL
             WHERE article_id = ?
               AND analysis_status IN ('failed', 'skipped')`,
          ).run(articleId);
          if (
            enqueueAiProcess(articleId, {
              feedId: fresh.feed_id,
              now: commitNow,
              ...(interactive ? { interactive: true } : {}),
            })
          ) {
            queuedMarkupAi = true;
          }
        }

        return {
          status: 'upgraded',
          upgraded: true,
          bodyReplaced: markupPromptChanged,
          content: sanitizedContent,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          queuedWork: queuedMarkupAi,
        };
      }

      const existingAi = db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(articleId) as
        { analysis_status: string; processed_at: number | null } | undefined;

      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const skipOrdinaryReadArchive = !interactive && isRead && !isSaved;
      const preserveUnsavedHiddenReadyAi =
        Boolean(fresh.hidden) &&
        !isSaved &&
        existingAi?.analysis_status === 'ready';
      const promptChanged = !areArticlePromptInputsEquivalent(
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: fresh.content,
        },
        {
          title: nextTitle,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: sanitizedContent,
        },
      );
      const rankingExcerptChanged = !areRankingExcerptsEquivalent(
        fresh.content,
        sanitizedContent,
      );
      const keepReadyAi =
        existingAi?.analysis_status === 'ready' && !promptChanged;
      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        sanitizedContent,
      );
      const queueAi = isAiProcessingConfigured();

      const applied = updateArticleExtractedContent(
        articleId,
        {
          content: sanitizedContent,
          title: options.title,
          imageUrl: options.imageUrl,
          now: commitNow,
          deleteJevJobs: Boolean(fresh.hidden),
          markReadyAiStale:
            promptChanged &&
            !skipOrdinaryReadArchive &&
            (!fresh.hidden || isSaved) &&
            !preserveUnsavedHiddenReadyAi,
          ...(hasExpectedContent
            ? { expectedContent: expectedContentValue ?? null }
            : {}),
        },
        db,
      );
      if (!applied) {
        return { status: 'conflict', upgraded: false, queuedWork: false };
      }

      const baseEligible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      let isVisible = baseEligible && !fresh.hidden;

      if (!interactive && isVisible && !isRead && !isSaved) {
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
          db.prepare(
            `DELETE FROM jobs
             WHERE type = 'jev_process'
               AND status != 'processing'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.articleId') = ?`,
          ).run(articleId);
        }
      }

      if (options.settleCrawl) {
        const crawlCompletedAt =
          existingAi?.processed_at != null
            ? Math.max(commitNow, Number(existingAi.processed_at) + 1)
            : commitNow;
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: options.recordCrawlIfMissing !== false,
          now: crawlCompletedAt,
          result: { upgraded: true, status: 'upgraded', source },
        });
      }

      const aiEligible =
        interactive || isSaved
          ? isArticleEligibleForInteractiveAi(articleId, db) &&
            !preserveUnsavedHiddenReadyAi
          : isVisible && !isRead;

      let queuedWork = false;
      let queuedAi = false;

      if (
        aiEligible &&
        !skipOrdinaryReadArchive &&
        queueAi &&
        hasAnalysisText &&
        !keepReadyAi
      ) {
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
        const aiJob = enqueueAiProcess(articleId, {
          feedId: fresh.feed_id,
          now: commitNow,
          ...(interactive ? { interactive: true } : {}),
        });
        if (aiJob) {
          queuedAi = true;
          queuedWork = true;
        }
      }

      const shouldRefreshRanking =
        !isRead &&
        isVisible &&
        source !== 'archive' &&
        (rankingExcerptChanged || queuedAi);

      if (shouldRefreshRanking) {
        db.prepare(
          `
            UPDATE articles
            SET jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = ''
            WHERE id = ?
          `,
        ).run(articleId);
        db.prepare(
          `
            DELETE FROM jobs
            WHERE type = 'jev_process'
              AND status != 'processing'
              AND json_valid(payload) = 1
              AND json_extract(payload, '$.articleId') = ?
          `,
        ).run(articleId);
      }

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      if (shouldRefreshRanking) {
        if (interactive) {
          const currentRevision = getRankingFeedbackRevision(db);
          if (
            markArticleForRankingRefresh(articleId, currentRevision, commitNow)
          ) {
            db.prepare(
              `UPDATE ranking_refresh_queue
               SET heuristic_revision = ?
               WHERE article_id = ? AND requested_revision = ?`,
            ).run(currentRevision, articleId, currentRevision);
            queuedWork = true;
          }
        } else if (!queuedAi) {
          if (
            enqueueJevProcess(articleId, {
              feedId: fresh.feed_id,
              now: commitNow,
            })
          ) {
            queuedWork = true;
          }
        }
      }

      return {
        status: 'upgraded',
        upgraded: true,
        bodyReplaced: true,
        content: sanitizedContent,
        imageUrl: nextImageUrl,
        extractedLength: extractedPlainLength,
        previousLength,
        queuedWork,
      };
    })
    .immediate();
}

export function applyArticleContentUpgrade(
  articleId: string,
  options: CommitArticleContentUpgradeOptions,
  db = getDb(),
): ContentUpgradeOutcome {
  return commitArticleContentUpgrade(articleId, options, db);
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    /** Allow replacing longer bloated content when CSS selector matched or user requested forced refresh. */
    force?: boolean;
    /** Allow queued selector backfill crawls to replace longer noisy stored HTML on unsaved articles. */
    forceOverwrite?: boolean;
    /** Whether to emit SSE `article_updated` on upgrade/unchanged (defaults to true). */
    broadcast?: boolean;
    source?: ArticleUpgradeSource;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    now?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const commitNow = options.now ?? Date.now();
  const source: ArticleUpgradeSource =
    options.source ?? (options.interactive ? 'app_open' : 'background');
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options);
  if (initialSkip || !initial) {
    if (initial) {
      queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    }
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
      retryable: false,
    };
  }

  const { extracted, failure } =
    await fetchArticlePublisherWithDiagnostics(initial);
  if (!extracted || !extracted.content?.trim()) {
    const retryable = Boolean(extracted?.retryable ?? failure?.retryable);
    const retryAt = extracted?.retryAt ?? failure?.retryAt;
    const httpStatus = extracted?.httpStatus ?? failure?.httpStatus;
    const ssrfBlocked = extracted?.ssrfBlocked ?? failure?.ssrfBlocked;
    return {
      status: 'failed',
      upgraded: false,
      error:
        extracted?.error ||
        failure?.error ||
        'Failed to extract full text from publisher',
      retryable,
      ...(retryAt !== undefined ? { retryAt } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
    };
  }

  const extractedPlainLength = stripHtml(extracted.content).length;
  const selectorMatched = Boolean(extracted.selectorMatched);
  const queueAi = isAiProcessingConfigured();

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, options);
      if (freshSkip || !fresh) {
        return {
          outcome: (freshSkip ?? {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
          }) satisfies ArticleCrawlOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          feedId: fresh?.feed_id ?? initial.feed_id,
        };
      }

      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const summaryLength = stripHtml(fresh.summary || '').length;
      const hasCssSelector = Boolean(fresh.feed_css_selector?.trim());
      const removedSelectorMatched = Boolean(extracted.removedSelectorMatched);
      const contentChanged = extracted.content !== (fresh.content || '');
      const allowShorterUpgrade =
        contentChanged &&
        extractedPlainLength > 0 &&
        (Boolean(options.forceOverwrite) ||
          removedSelectorMatched ||
          (selectorMatched && (Boolean(options.force) || hasCssSelector)) ||
          (Boolean(options.force) && extractedPlainLength > summaryLength));

      if (extractedPlainLength <= previousLength && !allowShorterUpgrade) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
            ...(selectorMatched ? { selectorMatched: true } : {}),
          } satisfies ArticleCrawlOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          feedId: fresh.feed_id,
        };
      }

      const existingAi = db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(articleId) as
        { analysis_status: string; processed_at: number | null } | undefined;

      const nextImageUrl =
        fresh.image_url?.trim() || extracted.imageUrl?.trim() || '';
      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const skipOrdinaryReadArchive =
        !options.interactive && isRead && !isSaved;
      const preserveUnsavedHiddenReadyAi =
        Boolean(fresh.hidden) &&
        !isSaved &&
        existingAi?.analysis_status === 'ready';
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
      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const candidateQueueAi =
        !skipOrdinaryReadArchive &&
        queueAi &&
        hasAnalysisText &&
        !keepReadyAi &&
        !preserveUnsavedHiddenReadyAi;
      const shouldClearJev =
        !isRead &&
        isVisible &&
        source !== 'archive' &&
        (rankingExcerptChanged || candidateQueueAi);

      updateArticleExtractedContent(
        articleId,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          now: commitNow,
          clearJev: shouldClearJev,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale:
            promptChanged &&
            !skipOrdinaryReadArchive &&
            (!fresh.hidden || isSaved) &&
            !preserveUnsavedHiddenReadyAi,
        },
        db,
      );
      if (!options.interactive && isVisible && !isRead && !isSaved) {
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
          db.prepare(
            `DELETE FROM jobs
             WHERE type = 'jev_process'
               AND status != 'processing'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.articleId') = ?`,
          ).run(articleId);
        }
      }

      if (options.settleCrawl) {
        const crawlCompletedAt =
          existingAi?.processed_at != null
            ? Math.max(commitNow, Number(existingAi.processed_at) + 1)
            : commitNow;
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: options.recordCrawlIfMissing !== false,
          now: crawlCompletedAt,
          result: {
            upgraded: true,
            status: 'upgraded',
            source,
            ...(selectorMatched ? { selectorMatched: true } : {}),
          },
        });
      }

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      const aiEligible =
        options.interactive || isSaved
          ? isArticleEligibleForInteractiveAi(articleId, db) &&
            !preserveUnsavedHiddenReadyAi
          : isVisible && !isRead;
      const shouldQueueAi = aiEligible && candidateQueueAi;
      if (shouldQueueAi) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending',
               analysis_error = '',
               processed_at = NULL
           WHERE article_id = ?
             AND analysis_status IN ('failed', 'skipped')`,
        ).run(articleId);
      }

      const shouldRefreshRanking =
        !isRead &&
        isVisible &&
        source !== 'archive' &&
        (rankingExcerptChanged || shouldQueueAi);
      if (shouldRefreshRanking && options.interactive) {
        const currentRevision = getRankingFeedbackRevision(db);
        if (
          markArticleForRankingRefresh(articleId, currentRevision, commitNow)
        ) {
          db.prepare(
            `UPDATE ranking_refresh_queue
             SET heuristic_revision = ?
             WHERE article_id = ? AND requested_revision = ?`,
          ).run(currentRevision, articleId, currentRevision);
        }
      }

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          content: extracted.content,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          ...(selectorMatched ? { selectorMatched: true } : {}),
        } satisfies ArticleCrawlOutcome,
        shouldQueueAi,
        shouldQueueJev:
          shouldRefreshRanking && !options.interactive && !shouldQueueAi,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    if (txResult.shouldQueueAi) {
      enqueueAiProcess(articleId, {
        feedId: txResult.feedId,
        now: commitNow,
        ...(options.interactive ? { interactive: true } : {}),
      });
    } else if (txResult.shouldQueueJev) {
      enqueueJevProcess(articleId, { feedId: txResult.feedId, now: commitNow });
    }
    if (options.broadcast !== false) {
      broadcastArticleUpdated({
        articleId,
        feedId: txResult.feedId,
        status: 'upgraded',
        upgraded: true,
        content: txResult.outcome.content,
        ...(txResult.outcome.imageUrl
          ? { imageUrl: txResult.outcome.imageUrl }
          : {}),
        bodyOrigin: 'crawled',
      });
    }
  } else if (txResult.outcome.status === 'unchanged') {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
    if (options.broadcast !== false) {
      broadcastArticleUpdated({
        articleId,
        feedId: txResult.feedId,
        status: 'unchanged',
        upgraded: false,
        content: txResult.outcome.content,
        ...(txResult.outcome.imageUrl
          ? { imageUrl: txResult.outcome.imageUrl }
          : {}),
      });
    }
  } else if (txResult.outcome.status === 'skipped') {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now: commitNow });
  }

  return txResult.outcome;
}
