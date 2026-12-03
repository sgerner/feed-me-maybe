import {
  isArticleEligibleForAiEnrichment,
  settlePendingAiMetadataIfIneligible,
} from '#lib/server/ai/eligibility.ts';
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
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import {
  getRankingFeedbackRevision,
  markArticleForRankingRefresh,
} from '#lib/server/ranking-freshness.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import {
  restoresUserContentIds,
  sanitizeHtml,
  stripHtmlToText,
} from '#lib/utils/format.ts';

export type ContentUpgradeSource =
  'background_crawl' | 'app_open' | 'manual' | 'archive';

export type ContentUpgradeOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      bodyReplaced: boolean;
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
      status: 'conflict';
      upgraded: false;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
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
  thumbs_up: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  ai_analysis_status: string | null;
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.summary, a.content,
         a.image_url, a.read, a.saved, a.hidden, a.rejected,
         a.thumbs_up, a.thumbs_down,
         a.cleared_at,
         f.enabled AS feed_enabled,
         f.use_proxy AS feed_use_proxy,
         f.fetch_full_text AS feed_fetch_full_text,
         f.css_selector AS feed_css_selector,
         am.analysis_status AS ai_analysis_status
  FROM articles a
  JOIN feeds f ON f.id = a.feed_id
  LEFT JOIN article_ai_metadata am ON am.article_id = a.id
  WHERE a.id = ?
`;

function hasBodyOriginColumn(db = getDb()): boolean {
  const columns = db.prepare('PRAGMA table_info(articles)').all() as Array<{
    name: string;
  }>;
  return columns.some((col) => col.name === 'body_origin');
}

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
    if (row.saved && stripHtml(row.content || '').length > 0) {
      return { status: 'skipped', upgraded: false, reason: 'article_saved' };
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
  },
  db = getDb(),
): boolean {
  const commitNow = options.now ?? Date.now();
  const hasExpectedContent = 'expectedContent' in options;
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const bodyOriginClause = hasBodyOriginColumn(db)
    ? "body_origin = 'crawled',"
    : '';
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
                ${bodyOriginClause}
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
                ${bodyOriginClause}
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

function getStoredPlainTextLength(
  content: string | null | undefined,
  summary: string | null | undefined,
  interactive = false,
): number {
  if (interactive) {
    return Math.max(
      stripHtmlToText(content).length,
      stripHtmlToText(summary).length,
    );
  }
  return Math.max(
    stripHtml(content || '').length,
    stripHtml(summary || '').length,
  );
}

export function applyArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    archiveUrl?: string | null;
    source: ContentUpgradeSource;
    expectedCurrentContent?: string | null;
    allowFootnoteIdRepair?: boolean;
    now?: number;
  },
): ContentUpgradeOutcome {
  const db = getDb();
  const interactive = options.source !== 'background_crawl';
  const hasExpectedContent = 'expectedCurrentContent' in options;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();
  const settledSource =
    options.source === 'archive' ? 'archive_open' : options.source;

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, interactive);
      if (freshSkip || !fresh) {
        return {
          outcome: (freshSkip ?? {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
          }) satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueBackgroundJev: false,
          feedId: fresh?.feed_id ?? '',
        };
      }

      if (
        hasExpectedContent &&
        (fresh.content ?? null) !== (options.expectedCurrentContent ?? null)
      ) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueBackgroundJev: false,
          feedId: fresh.feed_id,
        };
      }

      const baseUrl = getArticlePublisherTargetUrl(fresh) || '';
      const sanitizedContent = sanitizeHtml(
        options.content || '',
        baseUrl,
        options.archiveUrl ?? undefined,
      );
      const extractedPlainLength = interactive
        ? stripHtmlToText(sanitizedContent).length
        : stripHtml(sanitizedContent).length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
        interactive,
      );
      const textUpgraded =
        extractedPlainLength > previousLength ||
        (previousLength === 0 &&
          Boolean(options.allowFootnoteIdRepair) &&
          sanitizedContent.trim().length > 0 &&
          !(fresh.content || '').trim());
      const footnoteIdRepaired =
        !textUpgraded &&
        Boolean(options.allowFootnoteIdRepair) &&
        restoresUserContentIds(sanitizedContent, fresh.content, previousLength);

      if (!textUpgraded && !footnoteIdRepaired) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueBackgroundJev: false,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      if (!textUpgraded && footnoteIdRepaired) {
        const applied = updateArticleExtractedContent(
          articleId,
          {
            content: sanitizedContent,
            imageUrl: options.imageUrl,
            now: commitNow,
            clearJev: false,
            resetAiMetadata: false,
            ...(hasExpectedContent
              ? { expectedContent: options.expectedCurrentContent }
              : {}),
          },
          db,
        );
        if (!applied) {
          return {
            outcome: {
              status: 'conflict',
              upgraded: false,
            } satisfies ContentUpgradeOutcome,
            shouldQueueAi: false,
            shouldQueueBackgroundJev: false,
            feedId: fresh.feed_id,
          };
        }
        if (interactive) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: true,
            now: commitNow,
            result: {
              upgraded: true,
              status: 'upgraded',
              source: settledSource,
              bodyReplaced: false,
            },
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
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueBackgroundJev: false,
          feedId: fresh.feed_id,
        };
      }

      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      const applied = updateArticleExtractedContent(
        articleId,
        {
          content: sanitizedContent,
          imageUrl: options.imageUrl,
          now: commitNow,
          clearJev: isVisible,
          resetAiMetadata: false,
          ...(hasExpectedContent
            ? { expectedContent: options.expectedCurrentContent }
            : {}),
        },
        db,
      );
      if (!applied) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueBackgroundJev: false,
          feedId: fresh.feed_id,
        };
      }

      if (
        !interactive &&
        isVisible &&
        !fresh.read &&
        !fresh.saved &&
        !fresh.thumbs_up
      ) {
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

      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        sanitizedContent,
      );
      const shouldQueueAi = isVisible
        ? queueAi &&
          hasAnalysisText &&
          isArticleEligibleForAiEnrichment(articleId)
        : interactive &&
          fresh.ai_analysis_status !== 'ready' &&
          queueAi &&
          hasAnalysisText &&
          isArticleEligibleForAiEnrichment(articleId);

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
      } else if (!isVisible) {
        settlePendingAiMetadataIfIneligible(articleId, commitNow);
      }

      if (interactive) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: true,
          now: commitNow,
          result: {
            upgraded: true,
            status: 'upgraded',
            source: settledSource,
            bodyReplaced: true,
          },
        });
        if (isVisible) {
          const currentRevision = getRankingFeedbackRevision();
          markArticleForRankingRefresh(articleId, currentRevision, commitNow);
          updateHeuristicScore(articleId);
          refreshCombinedScore(articleId);
          db.prepare(
            `UPDATE ranking_refresh_queue
             SET heuristic_revision = ?
             WHERE article_id = ?`,
          ).run(currentRevision, articleId);
        } else {
          updateHeuristicScore(articleId);
          refreshCombinedScore(articleId);
        }
      } else {
        updateHeuristicScore(articleId);
        refreshCombinedScore(articleId);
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
        } satisfies ContentUpgradeOutcome,
        shouldQueueAi,
        shouldQueueBackgroundJev: !interactive && isVisible && !shouldQueueAi,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    if (txResult.shouldQueueAi) {
      enqueueAiProcess(articleId, {
        feedId: txResult.feedId,
        now: commitNow,
      });
    } else if (txResult.shouldQueueBackgroundJev) {
      enqueueJevProcess(articleId, {
        feedId: txResult.feedId,
        now: commitNow,
      });
    }
  }

  return txResult.outcome;
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    source?: Extract<ContentUpgradeSource, 'background_crawl' | 'app_open'>;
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

  const upgradeOutcome = applyArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    source:
      options.source ?? (options.interactive ? 'app_open' : 'background_crawl'),
    now: options.now,
  });

  if (upgradeOutcome.status === 'upgraded') {
    return {
      status: 'upgraded',
      upgraded: true,
      content: upgradeOutcome.content,
      imageUrl: upgradeOutcome.imageUrl,
      extractedLength: upgradeOutcome.extractedLength,
      previousLength: upgradeOutcome.previousLength,
    };
  }
  if (upgradeOutcome.status === 'unchanged') {
    return upgradeOutcome;
  }
  if (upgradeOutcome.status === 'skipped') {
    return upgradeOutcome;
  }
  return {
    status: 'failed',
    upgraded: false,
    error: 'Article changed concurrently while saving full text',
  };
}
