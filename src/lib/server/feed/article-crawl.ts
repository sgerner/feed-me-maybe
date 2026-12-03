import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { broadcast } from '#lib/server/realtime.ts';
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
      retryable: boolean;
      httpStatus?: number;
      retryAt?: number;
    };

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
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
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.summary, a.content,
         a.body_origin, a.image_url, a.read, a.saved, a.hidden, a.rejected,
         a.thumbs_down, a.cleared_at,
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
  options: { interactive?: boolean; force?: boolean } = {},
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (row.cleared_at != null || row.rejected || row.thumbs_down) {
    return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
  }
  if (row.hidden && hasExplicitHide(row.id)) {
    return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
  }
  if (!options.interactive && !options.force) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (row.hidden && !row.read) {
      return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
    }
  }
  if (!options.force && row.saved && stripHtml(row.content || '').length > 0) {
    return {
      status: 'skipped',
      upgraded: false,
      reason: 'saved_article_protected',
    };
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
                body_origin = 'crawled',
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
                body_origin = 'crawled',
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
          AND status != 'processing'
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

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    /** Allow explicit re-extraction (including saved articles and shorter selector replacements). */
    force?: boolean;
    now?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options);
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
      retryable: false,
    };
  }

  const runPublisherFetch = () => fetchArticlePublisherContent(initial);
  const { value: extracted, failure } =
    'withPublisherFetchDiagnostics' in archiveModule &&
    typeof archiveModule.withPublisherFetchDiagnostics === 'function'
      ? await archiveModule.withPublisherFetchDiagnostics(runPublisherFetch, {
          now: options.now,
        })
      : {
          value: await runPublisherFetch(),
          failure: undefined,
        };
  if (!extracted) {
    return {
      status: 'failed',
      upgraded: false,
      error: failure?.error || 'Failed to extract full text from publisher',
      retryable: failure?.retryable ?? false,
      ...(failure?.httpStatus !== undefined
        ? { httpStatus: failure.httpStatus }
        : {}),
      ...(failure?.retryAt !== undefined ? { retryAt: failure.retryAt } : {}),
    };
  }

  const extractedPlainText = stripHtml(extracted.content);
  const extractedPlainLength = extractedPlainText.length;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();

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
          shouldQueueScoring: false,
          feedId: fresh?.feed_id ?? initial.feed_id,
          summary: fresh?.summary ?? null,
        };
      }

      const previousPlainText = stripHtml(fresh.content || '');
      const summaryPlainLength = stripHtml(fresh.summary || '').length;
      const previousLength = Math.max(
        previousPlainText.length,
        summaryPlainLength,
      );
      const shouldReplaceShorter = Boolean(
        (extracted.selectorMatched &&
          (options.force || extractedPlainText !== previousPlainText)) ||
        (options.force &&
          extractedPlainLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
          extractedPlainLength > summaryPlainLength &&
          extractedPlainText !== previousPlainText),
      );
      if (extractedPlainLength <= previousLength && !shouldReplaceShorter) {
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
          feedId: fresh.feed_id,
          summary: fresh.summary,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || extracted.imageUrl?.trim() || '';

      updateArticleExtractedContent(
        articleId,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          now: commitNow,
          clearJev: true,
          resetAiMetadata: queueAi,
        },
        db,
      );

      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      if (isVisible && !fresh.read && !fresh.saved) {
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
        shouldQueueScoring: isVisible,
        feedId: fresh.feed_id,
        summary: fresh.summary,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    if (txResult.shouldQueueScoring) {
      if (
        queueAi &&
        hasArticleAnalysisText(txResult.summary, txResult.outcome.content)
      ) {
        enqueueAiProcess(articleId, {
          feedId: txResult.feedId,
          now: commitNow,
        });
      } else {
        enqueueJevProcess(articleId, {
          feedId: txResult.feedId,
          now: commitNow,
        });
      }
    }
    broadcast('article_updated', {
      articleId,
      feedId: txResult.feedId,
      status: 'upgraded',
      upgraded: true,
      content: txResult.outcome.content,
      imageUrl: txResult.outcome.imageUrl,
    });
  } else if (txResult.outcome.status === 'unchanged') {
    broadcast('article_updated', {
      articleId,
      feedId: txResult.feedId,
      status: 'unchanged',
      upgraded: false,
    });
  }

  return txResult.outcome;
}
