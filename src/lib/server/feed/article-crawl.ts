import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

export type ArticleUpgradeSource =
  'background' | 'app_open' | 'manual' | 'archive';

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
  SELECT a.id, a.feed_id, a.url, a.external_url, a.summary, a.content,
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
    deleteJevJobs?: boolean;
    expectedContent?: string | null;
    markReadyAiStale?: boolean;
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

  if (options.clearJev || options.deleteJevJobs) {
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

export function commitArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    expectedContent?: string | null;
    allowFootnoteIdRestore?: boolean;
    interactive?: boolean;
    source?: ArticleUpgradeSource;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    now?: number;
  },
  db = getDb(),
): ArticleContentCommitOutcome {
  const commitNow = options.now ?? Date.now();
  const source: ArticleUpgradeSource =
    options.source ?? (options.interactive ? 'app_open' : 'background');
  const hasExpectedContent = 'expectedContent' in options;

  return db
    .transaction((): ArticleContentCommitOutcome => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, options.interactive);
      if (freshSkip || !fresh) {
        return {
          status: 'skipped',
          upgraded: false,
          reason: freshSkip?.reason ?? 'article_not_found',
          queuedWork: false,
        };
      }

      const extractedPlainLength = stripHtml(options.content).length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      if (extractedPlainLength <= previousLength) {
        const existingUiLength = Math.max(
          stripHtmlToText(fresh.content).length,
          stripHtmlToText(fresh.summary).length,
        );
        const canApplyMarkupOnly =
          (Boolean(options.allowFootnoteIdRestore) &&
            restoresUserContentIds(
              options.content,
              fresh.content,
              existingUiLength,
            )) ||
          (previousLength === 0 &&
            options.content.trim().length > 0 &&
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

        const applied = updateArticleExtractedContent(
          articleId,
          {
            content: options.content,
            imageUrl: options.imageUrl,
            now: commitNow,
            ...(hasExpectedContent
              ? { expectedContent: options.expectedContent }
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
            result: { upgraded: false, status: 'unchanged', source },
          });
        }

        return {
          status: 'upgraded',
          upgraded: true,
          bodyReplaced: false,
          content: options.content,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          queuedWork: false,
        };
      }

      const existingAi = db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(articleId) as
        { analysis_status: string; processed_at: number | null } | undefined;

      const applied = updateArticleExtractedContent(
        articleId,
        {
          content: options.content,
          imageUrl: options.imageUrl,
          now: commitNow,
          deleteJevJobs: true,
          ...(hasExpectedContent
            ? { expectedContent: options.expectedContent }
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

      if (isVisible) {
        db.prepare(
          `
            UPDATE articles
            SET jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = ''
            WHERE id = ?
          `,
        ).run(articleId);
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

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      const eligibleForAi =
        baseEligible &&
        (isVisible ||
          Boolean(fresh.saved) ||
          (Boolean(options.interactive) &&
            !hasExplicitHide(articleId) &&
            existingAi?.analysis_status !== 'ready'));

      let queuedWork = false;
      let queuedAi = false;

      if (
        eligibleForAi &&
        isAiProcessingConfigured() &&
        hasArticleAnalysisText(fresh.summary, options.content)
      ) {
        const aiJob = enqueueAiProcess(articleId, {
          feedId: fresh.feed_id,
          now: commitNow,
          interactive: options.interactive,
        });
        if (aiJob) {
          queuedAi = true;
          queuedWork = true;
          if (existingAi?.analysis_status === 'ready') {
            db.prepare(
              `
                UPDATE article_ai_metadata
                SET analysis_error = '',
                    processed_at = NULL
                WHERE article_id = ? AND analysis_status = 'ready'
              `,
            ).run(articleId);
          } else if (
            existingAi?.analysis_status === 'failed' ||
            existingAi?.analysis_status === 'skipped'
          ) {
            db.prepare(
              `
                UPDATE article_ai_metadata
                SET analysis_status = 'pending',
                    analysis_error = '',
                    processed_at = NULL
                WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')
              `,
            ).run(articleId);
          }
        }
      }

      if (isVisible) {
        if (options.interactive) {
          if (markArticleForRankingRefresh(articleId, undefined, commitNow)) {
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
        content: options.content,
        imageUrl: nextImageUrl,
        extractedLength: extractedPlainLength,
        previousLength,
        queuedWork,
      };
    })
    .immediate();
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    source?: ArticleUpgradeSource;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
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

  const committed = commitArticleContentUpgrade(
    articleId,
    {
      content: extracted.content,
      imageUrl: extracted.imageUrl,
      interactive: options.interactive,
      source:
        options.source ?? (options.interactive ? 'app_open' : 'background'),
      settleCrawl: options.settleCrawl,
      recordCrawlIfMissing: options.recordCrawlIfMissing,
      now: options.now,
    },
    db,
  );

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
  if (committed.status === 'skipped') {
    return {
      status: 'skipped',
      upgraded: false,
      reason: committed.reason,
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
    reason: 'article_changed',
  };
}
