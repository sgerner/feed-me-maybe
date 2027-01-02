import type Database from 'better-sqlite3';
import {
  canAnalyzeExistingArticle,
  settlePendingAiMetadataIfIneligibleForArticles,
} from '#lib/server/ai/eligibility.ts';
import { getDb } from '#lib/server/db/index.ts';
import { deleteJobsForFeeds } from '#lib/server/feed/job-queue.ts';
import { parseJsonTextArray } from '#lib/server/normalization.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';

export class FeedMergeError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'FeedMergeError';
    this.status = status;
  }
}

export interface MergeFeedsResult {
  success: true;
  sourceFeedId: string;
  targetFeedId: string;
  movedArticles: number;
  mergedArticles: number;
  preservedHighlights: number;
  preservedTags: number;
  cancelledJobs: number;
  redirectedFromUrlRecorded: boolean;
  deletedArticleIds: string[];
  serverRevision: number;
}

interface FeedRow {
  id: string;
  url: string;
  redirected_from_url: string | null;
}

interface ArticleMergeRow {
  id: string;
  feed_id: string;
  guid: string | null;
  url: string;
  title: string;
  story_key: string;
  author: string | null;
  summary: string | null;
  content: string | null;
  feed_content: string | null;
  archive_content: string | null;
  archive_title: string | null;
  archive_url: string | null;
  body_origin: string;
  image_url: string | null;
  enclosure_url: string | null;
  enclosure_type: string | null;
  enclosure_kind: string | null;
  enclosure_length: number | null;
  enclosure_duration_seconds: number | null;
  enclosure_chapters_url: string | null;
  enclosure_chapters_type: string | null;
  enclosure_transcript_url: string | null;
  enclosure_transcript_type: string | null;
  external_url: string | null;
  comments_url: string | null;
  categories: string | null;
  published_at: number | null;
  fetched_at: number;
  read: number;
  read_at: number | null;
  saved: number;
  saved_at: number | null;
  hidden: number;
  hidden_at: number | null;
  cleared_at: number | null;
  snoozed_until: number | null;
  thumbs_up: number;
  boosted: number;
  thumbs_down: number;
  rejected: number;
  rejected_at: number | null;
  state_version: number;
  reading_progress_ratio: number | null;
  reading_checkpoint_heading_id: string | null;
  reading_checkpoint_heading_text: string | null;
  reading_checkpoint_updated_at: number | null;
  content_updated_at: number | null;
  revision_count: number;
  note: string;
  note_updated_at: string | null;
  created_at: number;
  updated_at: number;
}

interface AiMetadataRow {
  id: string;
  analysis_status: string;
  processed_at: number | null;
}

function isFreshReadyAiMetadata(row: AiMetadataRow): boolean {
  return row.analysis_status === 'ready' && row.processed_at != null;
}

function getAiMetadataRank(row: AiMetadataRow): number {
  if (isFreshReadyAiMetadata(row)) return 2;
  if (row.analysis_status === 'ready') return 1;
  return 0;
}

const ARTICLE_SELECT_COLUMNS = `
  id, feed_id, guid, url, title, story_key,
  author, summary, content, feed_content, archive_content, archive_title, archive_url,
  body_origin, image_url, enclosure_url, enclosure_type, enclosure_kind,
  enclosure_length, enclosure_duration_seconds, enclosure_chapters_url,
  enclosure_chapters_type, enclosure_transcript_url, enclosure_transcript_type,
  external_url, comments_url, categories,
  published_at, fetched_at, read, read_at, saved, saved_at,
  hidden, hidden_at, cleared_at, snoozed_until,
  thumbs_up, boosted, thumbs_down, rejected, rejected_at,
  state_version, reading_progress_ratio,
  reading_checkpoint_heading_id, reading_checkpoint_heading_text, reading_checkpoint_updated_at,
  content_updated_at, revision_count, note, note_updated_at,
  created_at, updated_at
`;

function normalizeUrlTitleKey(url: string, title: string): string {
  return `${url.trim()}\0${title.trim().toLowerCase()}`;
}

function minNullable(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.min(a, b);
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

function pickNonEmpty(
  primary: string | null | undefined,
  secondary: string | null | undefined,
): string {
  const first = (primary ?? '').trim();
  if (first.length > 0) return primary ?? '';
  return secondary ?? '';
}

function mergeCategories(
  targetCategories: string | null,
  sourceCategories: string | null,
): string {
  const categories = [
    ...new Set([
      ...parseJsonTextArray(targetCategories, Number.MAX_SAFE_INTEGER),
      ...parseJsonTextArray(sourceCategories, Number.MAX_SAFE_INTEGER),
    ]),
  ];
  return categories.length > 0 ? JSON.stringify(categories) : '';
}

type EnclosureFields = Pick<
  ArticleMergeRow,
  | 'enclosure_url'
  | 'enclosure_type'
  | 'enclosure_kind'
  | 'enclosure_length'
  | 'enclosure_duration_seconds'
  | 'enclosure_chapters_url'
  | 'enclosure_chapters_type'
  | 'enclosure_transcript_url'
  | 'enclosure_transcript_type'
>;

function hasEnclosureData(enclosure: EnclosureFields): boolean {
  return [
    enclosure.enclosure_type,
    enclosure.enclosure_kind,
    enclosure.enclosure_length,
    enclosure.enclosure_duration_seconds,
    enclosure.enclosure_chapters_url,
    enclosure.enclosure_chapters_type,
    enclosure.enclosure_transcript_url,
    enclosure.enclosure_transcript_type,
  ].some((value) =>
    typeof value === 'string' ? value.trim() !== '' : value != null,
  );
}

function mergeEnclosure(
  target: EnclosureFields,
  source: EnclosureFields,
): EnclosureFields {
  const targetHasUrl = Boolean(target.enclosure_url?.trim());
  const sourceHasUrl = Boolean(source.enclosure_url?.trim());
  const selected = targetHasUrl
    ? target
    : sourceHasUrl
      ? source
      : hasEnclosureData(target)
        ? target
        : source;

  return {
    enclosure_url: selected.enclosure_url,
    enclosure_type: selected.enclosure_type,
    enclosure_kind: selected.enclosure_kind,
    enclosure_length: selected.enclosure_length,
    enclosure_duration_seconds: selected.enclosure_duration_seconds,
    enclosure_chapters_url: selected.enclosure_chapters_url,
    enclosure_chapters_type: selected.enclosure_chapters_type,
    enclosure_transcript_url: selected.enclosure_transcript_url,
    enclosure_transcript_type: selected.enclosure_transcript_type,
  };
}

function mergeNotes(
  targetNote: string,
  targetUpdatedAt: string | null,
  sourceNote: string,
  sourceUpdatedAt: string | null,
  now: number,
): { note: string; noteUpdatedAt: string | null } {
  const t = (targetNote ?? '').trim();
  const s = (sourceNote ?? '').trim();

  if (!t && !s) {
    return {
      note: '',
      noteUpdatedAt: targetUpdatedAt ?? sourceUpdatedAt ?? null,
    };
  }
  if (!t) {
    return {
      note: sourceNote.trim(),
      noteUpdatedAt: sourceUpdatedAt ?? new Date(now).toISOString(),
    };
  }
  if (!s) {
    return {
      note: targetNote.trim(),
      noteUpdatedAt: targetUpdatedAt ?? new Date(now).toISOString(),
    };
  }
  if (t === s) {
    const latest = pickLatestIsoTimestamp(targetUpdatedAt, sourceUpdatedAt);
    return {
      note: t,
      noteUpdatedAt: latest,
    };
  }
  return {
    note: `${t}\n\n${s}`,
    noteUpdatedAt:
      pickLatestIsoTimestamp(targetUpdatedAt, sourceUpdatedAt) ??
      new Date(now).toISOString(),
  };
}

function pickLatestIsoTimestamp(
  a: string | null,
  b: string | null,
): string | null {
  if (!a) return b;
  if (!b) return a;
  const parsedA = Date.parse(a);
  const parsedB = Date.parse(b);
  if (!Number.isNaN(parsedA) && !Number.isNaN(parsedB)) {
    return parsedA >= parsedB ? a : b;
  }
  return a >= b ? a : b;
}

function compareTargetCandidate(
  a: ArticleMergeRow,
  b: ArticleMergeRow,
): number {
  if (a.saved !== b.saved) return b.saved - a.saved;
  if (a.read !== b.read) return b.read - a.read;
  const aTs = a.published_at ?? a.fetched_at;
  const bTs = b.published_at ?? b.fetched_at;
  if (aTs !== bTs) return aTs - bTs;
  return a.id.localeCompare(b.id);
}

/**
 * Transactionally merges all articles and user state from sourceFeedId into targetFeedId,
 * records sourceFeedId's URL in targetFeed.redirected_from_url when unset, cancels queued
 * jobs for the absorbed feed, bumps the server state revision, and deletes sourceFeedId.
 */
export function mergeFeeds(
  sourceFeedId: string,
  targetFeedId: string,
  db: Database.Database = getDb(),
  now = Date.now(),
): MergeFeedsResult {
  const normalizedSourceId =
    typeof sourceFeedId === 'string' ? sourceFeedId.trim() : '';
  const normalizedTargetId =
    typeof targetFeedId === 'string' ? targetFeedId.trim() : '';

  if (!normalizedSourceId) {
    throw new FeedMergeError('Source feed ID is required.', 400);
  }
  if (!normalizedTargetId) {
    throw new FeedMergeError('Target feed ID is required.', 400);
  }
  if (normalizedSourceId === normalizedTargetId) {
    throw new FeedMergeError('Cannot merge a feed into itself.', 400);
  }

  return db
    .transaction((): MergeFeedsResult => {
      const excludeSavedPages = excludeSavedPagesFeedSql(undefined, db);

      const sourceFeed = db
        .prepare(
          `SELECT id, url, redirected_from_url
           FROM feeds
           WHERE id = ? AND ${excludeSavedPages}`,
        )
        .get(normalizedSourceId) as FeedRow | undefined;
      if (!sourceFeed) {
        throw new FeedMergeError('Source feed not found.', 404);
      }

      const targetFeed = db
        .prepare(
          `SELECT id, url, redirected_from_url
           FROM feeds
           WHERE id = ? AND ${excludeSavedPages}`,
        )
        .get(normalizedTargetId) as FeedRow | undefined;
      if (!targetFeed) {
        throw new FeedMergeError('Target feed not found.', 404);
      }

      const targetArticles = db
        .prepare(
          `SELECT ${ARTICLE_SELECT_COLUMNS}
           FROM articles
           WHERE feed_id = ?`,
        )
        .all(normalizedTargetId) as ArticleMergeRow[];

      const sourceArticles = db
        .prepare(
          `SELECT ${ARTICLE_SELECT_COLUMNS}
           FROM articles
           WHERE feed_id = ?`,
        )
        .all(normalizedSourceId) as ArticleMergeRow[];

      // Build deterministic collision lookup maps on the target feed
      const sortedTargets = [...targetArticles].sort(compareTargetCandidate);
      const targetByStoryKey = new Map<string, ArticleMergeRow>();
      const targetByUrlTitle = new Map<string, ArticleMergeRow>();
      const targetByNoGuidUrlTitle = new Map<string, ArticleMergeRow>();

      for (const article of sortedTargets) {
        if (article.story_key && !targetByStoryKey.has(article.story_key)) {
          targetByStoryKey.set(article.story_key, article);
        }
        const urlTitleKey = normalizeUrlTitleKey(article.url, article.title);
        if (!targetByUrlTitle.has(urlTitleKey)) {
          targetByUrlTitle.set(urlTitleKey, article);
        }
        if (
          (!article.guid || article.guid === '') &&
          !targetByNoGuidUrlTitle.has(urlTitleKey)
        ) {
          targetByNoGuidUrlTitle.set(urlTitleKey, article);
        }
      }

      const nonCollidingIds: string[] = [];
      const collidingPairs: Array<{
        source: ArticleMergeRow;
        target: ArticleMergeRow;
      }> = [];

      for (const sourceArticle of sourceArticles) {
        const urlTitleKey = normalizeUrlTitleKey(
          sourceArticle.url,
          sourceArticle.title,
        );
        const isNoGuid = !sourceArticle.guid || sourceArticle.guid === '';

        let matchedTarget: ArticleMergeRow | undefined;
        if (sourceArticle.story_key) {
          matchedTarget = targetByStoryKey.get(sourceArticle.story_key);
        }
        if (!matchedTarget && isNoGuid) {
          matchedTarget = targetByNoGuidUrlTitle.get(urlTitleKey);
        }
        if (!matchedTarget) {
          matchedTarget = targetByUrlTitle.get(urlTitleKey);
        }

        if (matchedTarget) {
          collidingPairs.push({ source: sourceArticle, target: matchedTarget });
        } else {
          nonCollidingIds.push(sourceArticle.id);
        }
      }

      // Prepared statements for moving and merging
      const moveArticleStmt = db.prepare(
        'UPDATE articles SET feed_id = ? WHERE id = ?',
      );
      const countHighlightsStmt = db.prepare(
        'SELECT COUNT(*) AS cnt FROM article_highlights WHERE article_id = ?',
      );
      const countTagsStmt = db.prepare(
        'SELECT COUNT(*) AS cnt FROM article_tags WHERE article_id = ?',
      );

      let movedArticles = 0;
      let preservedHighlights = 0;
      let preservedTags = 0;

      // 1. Re-point all non-colliding articles to target feed
      for (const articleId of nonCollidingIds) {
        const highlightRow = countHighlightsStmt.get(articleId) as {
          cnt: number;
        };
        const tagRow = countTagsStmt.get(articleId) as { cnt: number };
        preservedHighlights += Number(highlightRow?.cnt || 0);
        preservedTags += Number(tagRow?.cnt || 0);
        moveArticleStmt.run(normalizedTargetId, articleId);
        movedArticles += 1;
      }

      if (nonCollidingIds.length > 0) {
        db.prepare(
          `UPDATE jobs
           SET payload = json_set(payload, '$.feedId', ?)
           WHERE type IN ('article_crawl', 'ai_process')
             AND json_valid(payload) = 1
             AND CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.feedId') END = ?
             AND CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.articleId') END IN (SELECT value FROM json_each(?))`,
        ).run(
          normalizedTargetId,
          normalizedSourceId,
          JSON.stringify(nonCollidingIds),
        );
      }

      // Prepared statements for merging colliding articles
      const updateTargetArticleStmt = db.prepare(`
        UPDATE articles
        SET author = ?,
            summary = ?,
            content = ?,
            feed_content = ?,
            archive_content = ?,
            archive_title = ?,
            archive_url = ?,
            body_origin = ?,
            image_url = ?,
            enclosure_url = ?,
            enclosure_type = ?,
            enclosure_kind = ?,
            enclosure_length = ?,
            enclosure_duration_seconds = ?,
            enclosure_chapters_url = ?,
            enclosure_chapters_type = ?,
            enclosure_transcript_url = ?,
            enclosure_transcript_type = ?,
            external_url = ?,
            comments_url = ?,
            categories = ?,
            published_at = ?,
            fetched_at = ?,
            read = ?,
            read_at = ?,
            saved = ?,
            saved_at = ?,
            hidden = ?,
            hidden_at = ?,
            cleared_at = ?,
            snoozed_until = ?,
            thumbs_up = ?,
            boosted = ?,
            thumbs_down = ?,
            rejected = ?,
            rejected_at = ?,
            state_version = ?,
            reading_progress_ratio = ?,
            reading_checkpoint_heading_id = ?,
            reading_checkpoint_heading_text = ?,
            reading_checkpoint_updated_at = ?,
            content_updated_at = ?,
            note = ?,
            note_updated_at = ?,
            created_at = ?,
            updated_at = ?
        WHERE id = ?
      `);
      const preserveRejectedStmt = db.prepare(
        'UPDATE articles SET rejected = ?, rejected_at = ? WHERE id = ?',
      );
      const reassignHighlightsStmt = db.prepare(
        'UPDATE article_highlights SET article_id = ? WHERE article_id = ?',
      );
      const unionTagsStmt = db.prepare(`
        INSERT OR IGNORE INTO article_tags (article_id, tag, normalized_tag, created_at)
        SELECT ?, tag, normalized_tag, created_at
        FROM article_tags
        WHERE article_id = ?
      `);
      const deleteSourceTagsStmt = db.prepare(
        'DELETE FROM article_tags WHERE article_id = ?',
      );
      const reassignInteractionsStmt = db.prepare(
        'UPDATE user_interactions SET article_id = ? WHERE article_id = ?',
      );
      const deleteConflictingStateHistoryStmt = db.prepare(`
        DELETE FROM article_state_history
        WHERE article_id = ?
          AND idempotency_key IN (
            SELECT idempotency_key
            FROM article_state_history
            WHERE article_id = ?
          )
      `);
      const reassignStateHistoryStmt = db.prepare(
        'UPDATE article_state_history SET article_id = ? WHERE article_id = ?',
      );
      const reassignRevisionsStmt = db.prepare(
        'UPDATE article_revisions SET article_id = ? WHERE article_id = ?',
      );
      const updateRevisionCountStmt = db.prepare(`
        UPDATE articles
        SET revision_count = (SELECT COUNT(*) FROM article_revisions WHERE article_id = ?)
        WHERE id = ?
      `);
      const deleteConflictingTranslationsStmt = db.prepare(`
        DELETE FROM article_translations
        WHERE article_id = ?
          AND EXISTS (
            SELECT 1
            FROM article_translations t
            WHERE t.article_id = ?
              AND t.target_lang = article_translations.target_lang
              AND t.content_hash = article_translations.content_hash
          )
      `);
      const reassignTranslationsStmt = db.prepare(
        'UPDATE article_translations SET article_id = ? WHERE article_id = ?',
      );
      const selectAiMetadataStmt = db.prepare(
        'SELECT id, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      );
      const deleteAiMetadataByArticleStmt = db.prepare(
        'DELETE FROM article_ai_metadata WHERE article_id = ?',
      );
      const reassignAiMetadataStmt = db.prepare(
        'UPDATE article_ai_metadata SET article_id = ? WHERE article_id = ?',
      );
      // Keeps jobs a user asked for (`interactive`, `manual`); the processor
      // rechecks eligibility for the former when it runs.
      const deleteQueuedAiJobsForArticleStmt = db.prepare(
        `DELETE FROM jobs
         WHERE type = 'ai_process'
           AND status = 'queued'
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END = ?
           AND COALESCE(
             CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.interactive') END, 0) != 1
           AND COALESCE(
             CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.manual') END, 0) != 1`,
      );
      const reassignScoreHistoryStmt = db.prepare(
        'UPDATE article_score_history SET article_id = ? WHERE article_id = ?',
      );

      let mergedArticles = 0;
      let cancelledJobs = 0;
      const deletedArticleIds: string[] = [];

      // 2. Merge colliding source articles into their surviving target articles
      for (const { source, target } of collidingPairs) {
        const mergedSaved = target.saved || source.saved ? 1 : 0;
        const mergedSavedAt = mergedSaved
          ? (maxNullable(target.saved_at, source.saved_at) ?? now)
          : null;

        const mergedRead = target.read || source.read ? 1 : 0;
        const mergedReadAt = mergedRead
          ? (maxNullable(target.read_at, source.read_at) ?? now)
          : null;

        const mergedThumbsUp = target.thumbs_up || source.thumbs_up ? 1 : 0;
        const mergedBoosted = target.boosted || source.boosted ? 1 : 0;
        const mergedThumbsDown =
          target.thumbs_down || source.thumbs_down ? 1 : 0;
        const mergedRejected =
          target.rejected || source.rejected || mergedThumbsDown ? 1 : 0;
        const mergedRejectedAt = mergedRejected
          ? (maxNullable(target.rejected_at, source.rejected_at) ?? now)
          : null;

        const mergedHidden = mergedSaved
          ? target.hidden
          : target.hidden || source.hidden
            ? 1
            : 0;
        const mergedHiddenAt = mergedHidden
          ? (maxNullable(target.hidden_at, source.hidden_at) ?? now)
          : null;

        const mergedClearedAt =
          target.cleared_at != null && source.cleared_at != null
            ? Math.max(target.cleared_at, source.cleared_at)
            : null;

        const mergedSnoozedUntil = maxNullable(
          target.snoozed_until,
          source.snoozed_until,
        );

        const mergedPublishedAt = minNullable(
          target.published_at,
          source.published_at,
        );
        const mergedFetchedAt = Math.min(target.fetched_at, source.fetched_at);
        const mergedCreatedAt = Math.min(target.created_at, source.created_at);
        const mergedUpdatedAt = Math.max(
          target.updated_at,
          source.updated_at,
          now,
        );
        const mergedContentUpdatedAt = maxNullable(
          target.content_updated_at,
          source.content_updated_at,
        );
        const mergedStateVersion =
          Math.max(target.state_version, source.state_version) + 1;

        const { note: mergedNote, noteUpdatedAt: mergedNoteUpdatedAt } =
          mergeNotes(
            target.note,
            target.note_updated_at,
            source.note,
            source.note_updated_at,
            now,
          );

        const targetProgress = target.reading_progress_ratio;
        const sourceProgress = source.reading_progress_ratio;
        const useSourceProgress =
          sourceProgress != null &&
          (targetProgress == null || sourceProgress > targetProgress);
        const mergedProgress = useSourceProgress
          ? sourceProgress
          : targetProgress;
        const mergedCheckpointId = useSourceProgress
          ? source.reading_checkpoint_heading_id
          : (target.reading_checkpoint_heading_id ??
            source.reading_checkpoint_heading_id);
        const mergedCheckpointText = useSourceProgress
          ? source.reading_checkpoint_heading_text
          : (target.reading_checkpoint_heading_text ??
            source.reading_checkpoint_heading_text);
        const mergedCheckpointUpdatedAt = useSourceProgress
          ? source.reading_checkpoint_updated_at
          : maxNullable(
              target.reading_checkpoint_updated_at,
              source.reading_checkpoint_updated_at,
            );

        const mergedAuthor = pickNonEmpty(target.author, source.author);
        const mergedSummary = pickNonEmpty(target.summary, source.summary);
        const mergedContent = pickNonEmpty(target.content, source.content);
        const mergedFeedContent = pickNonEmpty(
          target.feed_content,
          source.feed_content,
        );
        const mergedArchiveContent = pickNonEmpty(
          target.archive_content,
          source.archive_content,
        );
        const mergedArchiveTitle = pickNonEmpty(
          target.archive_title,
          source.archive_title,
        );
        const mergedArchiveUrl = pickNonEmpty(
          target.archive_url,
          source.archive_url,
        );
        const mergedBodyOrigin = pickNonEmpty(
          target.body_origin,
          source.body_origin,
        );
        const mergedImageUrl = pickNonEmpty(target.image_url, source.image_url);
        const mergedEnclosure = mergeEnclosure(target, source);
        const mergedExternalUrl = pickNonEmpty(
          target.external_url,
          source.external_url,
        );
        const mergedCommentsUrl = pickNonEmpty(
          target.comments_url,
          source.comments_url,
        );
        const mergedCategories = mergeCategories(
          target.categories,
          source.categories,
        );

        updateTargetArticleStmt.run(
          mergedAuthor,
          mergedSummary,
          mergedContent,
          mergedFeedContent,
          mergedArchiveContent,
          mergedArchiveTitle,
          mergedArchiveUrl,
          mergedBodyOrigin,
          mergedImageUrl,
          mergedEnclosure.enclosure_url,
          mergedEnclosure.enclosure_type,
          mergedEnclosure.enclosure_kind,
          mergedEnclosure.enclosure_length,
          mergedEnclosure.enclosure_duration_seconds,
          mergedEnclosure.enclosure_chapters_url,
          mergedEnclosure.enclosure_chapters_type,
          mergedEnclosure.enclosure_transcript_url,
          mergedEnclosure.enclosure_transcript_type,
          mergedExternalUrl,
          mergedCommentsUrl,
          mergedCategories,
          mergedPublishedAt,
          mergedFetchedAt,
          mergedRead,
          mergedReadAt,
          mergedSaved,
          mergedSavedAt,
          mergedHidden,
          mergedHiddenAt,
          mergedClearedAt,
          mergedSnoozedUntil,
          mergedThumbsUp,
          mergedBoosted,
          mergedThumbsDown,
          mergedRejected,
          mergedRejectedAt,
          mergedStateVersion,
          mergedProgress,
          mergedCheckpointId,
          mergedCheckpointText,
          mergedCheckpointUpdatedAt,
          mergedContentUpdatedAt,
          mergedNote,
          mergedNoteUpdatedAt,
          mergedCreatedAt,
          mergedUpdatedAt,
          target.id,
        );

        // articles_state_after_update sets rejected = NEW.thumbs_down when
        // read/saved/hidden/thumbs_down changes; restore rejected = 1 if needed.
        if (mergedRejected === 1 && mergedThumbsDown === 0) {
          preserveRejectedStmt.run(1, mergedRejectedAt, target.id);
        }

        // Keep in-memory target row current in case another source row collides with it
        target.author = mergedAuthor;
        target.summary = mergedSummary;
        target.content = mergedContent;
        target.feed_content = mergedFeedContent;
        target.archive_content = mergedArchiveContent;
        target.archive_title = mergedArchiveTitle;
        target.archive_url = mergedArchiveUrl;
        target.body_origin = mergedBodyOrigin;
        target.image_url = mergedImageUrl;
        target.enclosure_url = mergedEnclosure.enclosure_url;
        target.enclosure_type = mergedEnclosure.enclosure_type;
        target.enclosure_kind = mergedEnclosure.enclosure_kind;
        target.enclosure_length = mergedEnclosure.enclosure_length;
        target.enclosure_duration_seconds =
          mergedEnclosure.enclosure_duration_seconds;
        target.enclosure_chapters_url = mergedEnclosure.enclosure_chapters_url;
        target.enclosure_chapters_type =
          mergedEnclosure.enclosure_chapters_type;
        target.enclosure_transcript_url =
          mergedEnclosure.enclosure_transcript_url;
        target.enclosure_transcript_type =
          mergedEnclosure.enclosure_transcript_type;
        target.external_url = mergedExternalUrl;
        target.comments_url = mergedCommentsUrl;
        target.categories = mergedCategories;
        target.published_at = mergedPublishedAt;
        target.fetched_at = mergedFetchedAt;
        target.read = mergedRead;
        target.read_at = mergedReadAt;
        target.saved = mergedSaved;
        target.saved_at = mergedSavedAt;
        target.hidden = mergedHidden;
        target.hidden_at = mergedHiddenAt;
        target.cleared_at = mergedClearedAt;
        target.snoozed_until = mergedSnoozedUntil;
        target.thumbs_up = mergedThumbsUp;
        target.boosted = mergedBoosted;
        target.thumbs_down = mergedThumbsDown;
        target.rejected = mergedRejected;
        target.rejected_at = mergedRejectedAt;
        target.state_version = mergedStateVersion;
        target.reading_progress_ratio = mergedProgress;
        target.reading_checkpoint_heading_id = mergedCheckpointId;
        target.reading_checkpoint_heading_text = mergedCheckpointText;
        target.reading_checkpoint_updated_at = mergedCheckpointUpdatedAt;
        target.content_updated_at = mergedContentUpdatedAt;
        target.note = mergedNote;
        target.note_updated_at = mergedNoteUpdatedAt;
        target.created_at = mergedCreatedAt;
        target.updated_at = mergedUpdatedAt;

        // Reassign / union dependent rows
        preservedHighlights += reassignHighlightsStmt.run(
          target.id,
          source.id,
        ).changes;

        preservedTags += unionTagsStmt.run(target.id, source.id).changes;
        deleteSourceTagsStmt.run(source.id);

        reassignInteractionsStmt.run(target.id, source.id);

        deleteConflictingStateHistoryStmt.run(source.id, target.id);
        reassignStateHistoryStmt.run(target.id, source.id);

        const movedRevisions = reassignRevisionsStmt.run(
          target.id,
          source.id,
        ).changes;
        if (movedRevisions > 0) {
          updateRevisionCountStmt.run(target.id, target.id);
        }

        deleteConflictingTranslationsStmt.run(source.id, target.id);
        reassignTranslationsStmt.run(target.id, source.id);

        const sourceAi = selectAiMetadataStmt.get(source.id) as
          AiMetadataRow | undefined;
        if (sourceAi) {
          const targetAi = selectAiMetadataStmt.get(target.id) as
            AiMetadataRow | undefined;
          let adoptedSourceAi = false;
          if (!targetAi) {
            reassignAiMetadataStmt.run(target.id, source.id);
            adoptedSourceAi = true;
          } else if (
            getAiMetadataRank(sourceAi) > getAiMetadataRank(targetAi)
          ) {
            deleteAiMetadataByArticleStmt.run(target.id);
            reassignAiMetadataStmt.run(target.id, source.id);
            adoptedSourceAi = true;
          }
          if (adoptedSourceAi && isFreshReadyAiMetadata(sourceAi)) {
            cancelledJobs += deleteQueuedAiJobsForArticleStmt.run(
              target.id,
            ).changes;
          }
        }

        reassignScoreHistoryStmt.run(target.id, source.id);

        deletedArticleIds.push(source.id);
        mergedArticles += 1;
      }

      // 3. Record absorbed feed URL in target.redirected_from_url when unset
      let redirectedFromUrlRecorded = false;
      if (
        (!targetFeed.redirected_from_url ||
          targetFeed.redirected_from_url.trim() === '') &&
        sourceFeed.url.trim() !== ''
      ) {
        db.prepare(
          'UPDATE feeds SET redirected_from_url = ?, updated_at = ? WHERE id = ?',
        ).run(sourceFeed.url, now, normalizedTargetId);
        redirectedFromUrlRecorded = true;
      }

      // 4. Delete jobs for absorbed feed (and its remaining colliding articles)
      cancelledJobs += deleteJobsForFeeds([normalizedSourceId], db);

      // 5. Delete absorbed feed row (cascades remaining colliding source articles and fetch logs)
      db.prepare(`DELETE FROM feeds WHERE id = ? AND ${excludeSavedPages}`).run(
        normalizedSourceId,
      );

      // 6. Cancel queued AI jobs and settle pending AI metadata for newly ineligible articles
      const affectedArticleIds = [
        ...new Set([
          ...nonCollidingIds,
          ...collidingPairs.map(({ target }) => target.id),
        ]),
      ];
      if (affectedArticleIds.length > 0) {
        for (const articleId of affectedArticleIds) {
          if (
            !canAnalyzeExistingArticle(articleId, {
              interactive: false,
              now,
              db,
            })
          ) {
            cancelledJobs +=
              deleteQueuedAiJobsForArticleStmt.run(articleId).changes;
          }
        }
        settlePendingAiMetadataIfIneligibleForArticles(
          affectedArticleIds,
          now,
          db,
        );
      }

      // 7. Bump server state revision
      const serverRevision = bumpServerStateRevision(db, now);

      return {
        success: true,
        sourceFeedId: normalizedSourceId,
        targetFeedId: normalizedTargetId,
        movedArticles,
        mergedArticles,
        preservedHighlights,
        preservedTags,
        cancelledJobs,
        redirectedFromUrlRecorded,
        deletedArticleIds,
        serverRevision,
      };
    })
    .immediate();
}
