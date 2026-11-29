import { isArticleEligibleForAiEnrichment } from '#lib/server/ai/eligibility.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  enqueueAiProcess,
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
import { countUserContentIds, sanitizeHtml } from '#lib/utils/format.ts';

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
): number {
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
    source: ContentUpgradeSource;
    expectedCurrentContent?: string | null;
    allowFootnoteIdRepair?: boolean;
    now?: number;
  },
): ContentUpgradeOutcome {
  const db = getDb();
  const commitNow = options.now ?? Date.now();
  const queueAi = isAiProcessingConfigured();
  const interactive = options.source !== 'background_crawl';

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
          feedId: fresh?.feed_id ?? '',
        };
      }

      if (
        options.expectedCurrentContent !== undefined &&
        (fresh.content ?? null) !== (options.expectedCurrentContent ?? null)
      ) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          feedId: fresh.feed_id,
        };
      }

      const baseUrl = getArticlePublisherTargetUrl(fresh) || '';
      const sanitizedContent = sanitizeHtml(options.content || '', baseUrl);
      const extractedPlainText = stripHtml(sanitizedContent);
      const extractedPlainLength = extractedPlainText.length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const textUpgraded = extractedPlainLength > previousLength;
      const restoresMissingIds =
        Boolean(options.allowFootnoteIdRepair) &&
        extractedPlainLength === previousLength &&
        previousLength > 0 &&
        extractedPlainText === stripHtml(fresh.content || '') &&
        countUserContentIds(sanitizedContent) >
          countUserContentIds(fresh.content);

      if (!textUpgraded && !restoresMissingIds) {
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
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      if (!textUpgraded && restoresMissingIds) {
        db.prepare(
          `
            UPDATE articles
            SET content = ?,
                image_url = COALESCE(NULLIF(image_url, ''), ?),
                updated_at = ?
            WHERE id = ?
          `,
        ).run(sanitizedContent, options.imageUrl || null, commitNow, articleId);

        if (interactive) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: true,
            result: {
              upgraded: true,
              status: 'upgraded',
              source: options.source,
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
          } satisfies ContentUpgradeOutcome,
          shouldQueueAi: false,
          feedId: fresh.feed_id,
        };
      }

      db.prepare(
        `
          UPDATE articles
          SET content = ?,
              image_url = COALESCE(NULLIF(image_url, ''), ?),
              jev_score = NULL,
              jev_processed_at = NULL,
              jev_error = '',
              updated_at = ?
          WHERE id = ?
        `,
      ).run(sanitizedContent, options.imageUrl || null, commitNow, articleId);

      if (interactive) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: true,
          result: {
            upgraded: true,
            status: 'upgraded',
            source: options.source,
          },
          now: commitNow,
        });
      }

      let isVisibleForRanking =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      if (!interactive && isVisibleForRanking && !fresh.read && !fresh.saved) {
        applyPreferenceModelToArticle(articleId);
        const refreshed = db
          .prepare(
            'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
          )
          .get(articleId) as
          { hidden: number; rejected: number; thumbs_down: number } | undefined;
        isVisibleForRanking =
          Boolean(refreshed) &&
          !refreshed?.hidden &&
          !refreshed?.rejected &&
          !refreshed?.thumbs_down;
      }

      const shouldQueueAi =
        queueAi &&
        isArticleEligibleForAiEnrichment(articleId) &&
        hasArticleAnalysisText(fresh.summary, sanitizedContent);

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

      if (isVisibleForRanking) {
        db.prepare(
          `
            DELETE FROM jobs
            WHERE type = 'jev_process'
              AND status IN ('completed', 'failed')
              AND json_valid(payload) = 1
              AND json_extract(payload, '$.articleId') = ?
          `,
        ).run(articleId);
        const currentRevision = getRankingFeedbackRevision();
        markArticleForRankingRefresh(articleId, currentRevision, commitNow);
        updateHeuristicScore(articleId);
        refreshCombinedScore(articleId);
        db.prepare(
          'UPDATE ranking_refresh_queue SET heuristic_revision = ? WHERE article_id = ? AND requested_revision = ?',
        ).run(currentRevision, articleId, currentRevision);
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
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded && txResult.shouldQueueAi) {
    enqueueAiProcess(articleId, { feedId: txResult.feedId, now: commitNow });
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

  const source: ContentUpgradeSource =
    options.source ?? (options.interactive ? 'app_open' : 'background_crawl');
  const upgraded = applyArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    source,
    now: options.now,
  });

  if (upgraded.status === 'skipped') {
    return upgraded;
  }
  if (upgraded.status === 'conflict') {
    return {
      status: 'unchanged',
      upgraded: false,
      content: initial.content || '',
      imageUrl: initial.image_url || '',
      extractedLength: stripHtml(extracted.content).length,
      previousLength: getStoredPlainTextLength(
        initial.content,
        initial.summary,
      ),
    };
  }
  if (upgraded.status === 'unchanged') {
    return upgraded;
  }
  return {
    status: 'upgraded',
    upgraded: true,
    content: upgraded.content,
    imageUrl: upgraded.imageUrl,
    extractedLength: upgraded.extractedLength,
    previousLength: upgraded.previousLength,
  };
}
