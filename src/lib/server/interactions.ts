import type Database from 'better-sqlite3';
import { advanceReadingProgressRevision } from '#lib/server/local-ranking-refresh.ts';
import { DEEP_READ_RATIO } from '#lib/server/reading-interests.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';

export type InteractionType =
  | 'read'
  | 'unread'
  | 'hide'
  | 'save'
  | 'thumbs_up'
  | 'unthumbs_up'
  | 'thumbs_down'
  | 'boost'
  | 'unhide'
  | 'unsave'
  | 'open'
  | 'reading_checkpoint';

export type ReadingCheckpoint = {
  ratio: number;
  headingId: string | null;
  headingText: string | null;
  updatedAt: number;
};

const MAX_HEADING_ID_LENGTH = 200;
const MAX_HEADING_TEXT_LENGTH = 240;

function normalizeOptionalHeadingField(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function normalizeReadingCheckpoint(
  raw: unknown,
  fallbackTimestamp?: number,
): ReadingCheckpoint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.ratio !== 'number' || !Number.isFinite(record.ratio)) {
    return null;
  }
  const clampedRatio =
    Math.round(Math.min(1, Math.max(0, record.ratio)) * 10000) / 10000;
  const rawUpdatedAt =
    typeof record.updatedAt === 'number' &&
    Number.isFinite(record.updatedAt) &&
    record.updatedAt > 0
      ? Math.floor(record.updatedAt)
      : typeof fallbackTimestamp === 'number' &&
          Number.isFinite(fallbackTimestamp) &&
          fallbackTimestamp > 0
        ? Math.floor(fallbackTimestamp)
        : Date.now();
  return {
    ratio: clampedRatio,
    headingId: normalizeOptionalHeadingField(
      record.headingId,
      MAX_HEADING_ID_LENGTH,
    ),
    headingText: normalizeOptionalHeadingField(
      record.headingText,
      MAX_HEADING_TEXT_LENGTH,
    ),
    updatedAt: rawUpdatedAt,
  };
}

const SAFE_INTERACTION_METADATA_SQL =
  "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";

export function getReadingCheckpoint(
  articleId: string,
  db: Database.Database = getDb(),
): ReadingCheckpoint | null {
  if (!articleId) return null;
  const articleRow = db
    .prepare(
      `SELECT reading_progress_ratio,
              reading_checkpoint_heading_id,
              reading_checkpoint_heading_text,
              reading_checkpoint_updated_at
       FROM articles
       WHERE id = ?`,
    )
    .get(articleId) as
    | {
        reading_progress_ratio: number | null;
        reading_checkpoint_heading_id: string | null;
        reading_checkpoint_heading_text: string | null;
        reading_checkpoint_updated_at: number | null;
      }
    | undefined;
  if (
    articleRow &&
    typeof articleRow.reading_progress_ratio === 'number' &&
    Number.isFinite(articleRow.reading_progress_ratio)
  ) {
    return normalizeReadingCheckpoint(
      {
        ratio: articleRow.reading_progress_ratio,
        headingId: articleRow.reading_checkpoint_heading_id,
        headingText: articleRow.reading_checkpoint_heading_text,
        updatedAt: articleRow.reading_checkpoint_updated_at ?? undefined,
      },
      articleRow.reading_checkpoint_updated_at ?? undefined,
    );
  }

  const row = db
    .prepare(
      `SELECT metadata, timestamp
       FROM user_interactions
       WHERE interaction_type = 'reading_checkpoint'
         AND article_id = ?
         AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
       ORDER BY timestamp DESC, rowid DESC
       LIMIT 1`,
    )
    .get(articleId) as
    { metadata: string | null; timestamp: number } | undefined;
  if (!row || !row.metadata) return null;
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    return normalizeReadingCheckpoint(parsed, row.timestamp);
  } catch {
    return null;
  }
}

export function saveReadingCheckpoint(
  articleId: string,
  input: {
    ratio: number;
    headingId?: string | null;
    headingText?: string | null;
    updatedAt?: number;
  },
  db: Database.Database = getDb(),
):
  { status: 'not_found' } | { status: 'saved'; checkpoint: ReadingCheckpoint } {
  const articleRow = db
    .prepare(
      `SELECT id,
              reading_progress_ratio,
              reading_checkpoint_heading_id,
              reading_checkpoint_heading_text,
              reading_checkpoint_updated_at
       FROM articles
       WHERE id = ?`,
    )
    .get(articleId) as
    | {
        id: string;
        reading_progress_ratio: number | null;
        reading_checkpoint_heading_id: string | null;
        reading_checkpoint_heading_text: string | null;
        reading_checkpoint_updated_at: number | null;
      }
    | undefined;
  if (!articleRow) {
    return { status: 'not_found' };
  }

  const timestamp =
    typeof input.updatedAt === 'number' &&
    Number.isFinite(input.updatedAt) &&
    input.updatedAt > 0
      ? Math.floor(input.updatedAt)
      : Date.now();
  const checkpoint = normalizeReadingCheckpoint(
    {
      ratio: input.ratio,
      headingId: input.headingId ?? null,
      headingText: input.headingText ?? null,
      updatedAt: timestamp,
    },
    timestamp,
  );
  if (!checkpoint) {
    throw new ArticleStateError('Invalid reading checkpoint payload', 400);
  }

  const serialized = JSON.stringify(checkpoint);
  let progressChanged = false;
  const persistTx = db.transaction((): ReadingCheckpoint => {
    const currentArticle = db
      .prepare(
        `SELECT reading_progress_ratio,
                reading_checkpoint_heading_id,
                reading_checkpoint_heading_text,
                reading_checkpoint_updated_at
         FROM articles
         WHERE id = ?`,
      )
      .get(articleId) as
      | {
          reading_progress_ratio: number | null;
          reading_checkpoint_heading_id: string | null;
          reading_checkpoint_heading_text: string | null;
          reading_checkpoint_updated_at: number | null;
        }
      | undefined;
    if (
      currentArticle &&
      typeof currentArticle.reading_checkpoint_updated_at === 'number' &&
      Number.isFinite(currentArticle.reading_checkpoint_updated_at) &&
      currentArticle.reading_checkpoint_updated_at > checkpoint.updatedAt &&
      typeof currentArticle.reading_progress_ratio === 'number' &&
      Number.isFinite(currentArticle.reading_progress_ratio)
    ) {
      const existing = normalizeReadingCheckpoint(
        {
          ratio: currentArticle.reading_progress_ratio,
          headingId: currentArticle.reading_checkpoint_heading_id,
          headingText: currentArticle.reading_checkpoint_heading_text,
          updatedAt: currentArticle.reading_checkpoint_updated_at,
        },
        currentArticle.reading_checkpoint_updated_at,
      );
      if (existing) {
        return existing;
      }
    }

    const existingRows = db
      .prepare(
        `SELECT id, metadata, timestamp
         FROM user_interactions
         WHERE interaction_type = 'reading_checkpoint'
           AND article_id = ?
           AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
         ORDER BY timestamp DESC, rowid DESC`,
      )
      .all(articleId) as Array<{
      id: string;
      metadata: string | null;
      timestamp: number;
    }>;
    if (existingRows.length > 0 && existingRows[0]?.metadata) {
      try {
        const parsedExisting: unknown = JSON.parse(existingRows[0].metadata);
        const existingCheckpoint = normalizeReadingCheckpoint(
          parsedExisting,
          existingRows[0].timestamp,
        );
        if (
          existingCheckpoint &&
          existingCheckpoint.updatedAt > checkpoint.updatedAt
        ) {
          db.prepare(
            `UPDATE articles
             SET reading_progress_ratio = ?,
                 reading_checkpoint_heading_id = ?,
                 reading_checkpoint_heading_text = ?,
                 reading_checkpoint_updated_at = ?
             WHERE id = ?
               AND (reading_checkpoint_updated_at IS NULL OR reading_checkpoint_updated_at < ?)`,
          ).run(
            existingCheckpoint.ratio,
            existingCheckpoint.headingId,
            existingCheckpoint.headingText,
            existingCheckpoint.updatedAt,
            articleId,
            existingCheckpoint.updatedAt,
          );
          return existingCheckpoint;
        }
      } catch {
        // Ignore malformed legacy metadata and overwrite below.
      }
    }

    if (existingRows.length > 0) {
      const primaryId = existingRows[0]!.id;
      db.prepare(
        'UPDATE user_interactions SET timestamp = ?, metadata = ? WHERE id = ?',
      ).run(timestamp, serialized, primaryId);
      for (let i = 1; i < existingRows.length; i += 1) {
        db.prepare('DELETE FROM user_interactions WHERE id = ?').run(
          existingRows[i]!.id,
        );
      }
    } else {
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'reading_checkpoint', ?, ?)`,
      ).run(crypto.randomUUID(), articleId, timestamp, serialized);
    }

    db.prepare(
      `UPDATE articles
       SET reading_progress_ratio = ?,
           reading_checkpoint_heading_id = ?,
           reading_checkpoint_heading_text = ?,
           reading_checkpoint_updated_at = ?
       WHERE id = ?
         AND (reading_checkpoint_updated_at IS NULL OR reading_checkpoint_updated_at <= ?)`,
    ).run(
      checkpoint.ratio,
      checkpoint.headingId,
      checkpoint.headingText,
      checkpoint.updatedAt,
      articleId,
      checkpoint.updatedAt,
    );

    // A checkpoint can strengthen a deliberate open. Crossing the threshold
    // changes the local model once, not on every scroll or stale replay.
    if (
      (currentArticle?.reading_progress_ratio ?? 0) >= DEEP_READ_RATIO !==
        checkpoint.ratio >= DEEP_READ_RATIO &&
      db
        .prepare(
          "SELECT 1 FROM user_interactions WHERE article_id=? AND interaction_type='open' LIMIT 1",
        )
        .get(articleId)
    ) {
      advanceReadingProgressRevision(db, Date.now());
      progressChanged = true;
    }
    return checkpoint;
  });
  const persisted = persistTx();
  if (progressChanged) wakePoller();

  return { status: 'saved', checkpoint: persisted };
}

export function recordInteraction(
  articleId: string,
  type: Exclude<InteractionType, 'reading_checkpoint'>,
  options: { visibleArticleIds?: unknown; hideOnOpen?: boolean } = {},
): { read: boolean; hidden: boolean; warning?: string } | null {
  const action: ArticleStateAction = type === 'thumbs_down' ? 'reject' : type;
  try {
    const result = applyArticleState({
      articleIds: [articleId],
      action,
      ...(options.visibleArticleIds !== undefined
        ? { visibleArticleIds: options.visibleArticleIds }
        : {}),
      ...(action === 'open' && options.hideOnOpen !== undefined
        ? { hideOnOpen: options.hideOnOpen }
        : {}),
    });
    const after = result.changes[0]?.after;
    return after
      ? {
          read: after.read,
          hidden: after.hidden,
          ...(result.warning ? { warning: result.warning } : {}),
        }
      : null;
  } catch (error: unknown) {
    if (error instanceof ArticleStateError && error.status === 404) {
      return null;
    }
    throw error;
  }
}
