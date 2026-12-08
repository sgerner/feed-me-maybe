import type Database from 'better-sqlite3';
import { normalizeCategory } from '#lib/category.ts';
import { resolveFeedUnreadOnly } from '#lib/constants/article-sort.ts';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import {
  buildRecoveryHideReasonExpression,
  RECOVERY_REASON_FILTERS,
  type HideReason,
  type RecoveryKind,
  type RecoveryReasonFilter,
} from '#lib/server/article-state.ts';
import {
  CALM_BRIEFING_MAX_DAYS,
  CALM_BRIEFING_MIN_DAYS,
  getCachedDigestNeighbors,
  WEEKLY_DIGEST_WINDOW_DAYS,
} from '#lib/server/digest.ts';
import { buildAutoHiddenWhereClause } from '#lib/server/feed/articles.ts';
import {
  buildHistoryVisibleWhereClause,
  buildPureHideOnOpenWhereClause,
  readOrderExpression,
} from '#lib/server/history.ts';
import {
  queryKeysetNeighbors,
  queryRankedFeedKeysetNeighbors,
  type ArticleNeighbors,
} from '#lib/server/neighbor-window.ts';
import {
  buildFeedDiversityCte,
  buildGlobalStreamFilter,
  diversifiedScoreExpression,
  effectiveTimestampExpression,
  parseArticleSort,
  parseSavedArticleSort,
  rankingOrderExpression,
  rankingScoreExpression,
  savedTimestampExpression,
  type ArticleSort,
} from '#lib/server/ranking.ts';
import {
  appendSearchFilterClauses,
  findSearchNeighbors,
  parseSearchQuery,
  type ParsedSearchQuery,
} from '#lib/server/search.ts';
import { getScoreHistoryWatermark } from '#lib/server/state-revision.ts';
import { getGlobalStreamDefaults } from '#lib/server/settings.ts';

export type { ArticleNeighbors };

type ArticleNeighborSeed = {
  id: string;
  feed_id: string;
  published_at?: number | null;
  fetched_at?: number | null;
};

const INTERNAL_ORIGIN = 'http://feed-me-maybe.local';
const RECOVERY_TIMESTAMP_EXPR =
  'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';
const ACTIVE_UI_METADATA_EXPR =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
const ACTIVE_INTERACTION_PREDICATE = `COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.undone_at'), 0) = 0`;

function hadPriorUnreadStreamState(
  db: Database.Database,
  articleId: string,
): boolean {
  const row = db
    .prepare(
      `
      SELECT
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.read') = 0
            AND ash.undone_at IS NULL
        ) AS had_history,
        EXISTS (
          SELECT 1
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND (
              ui.interaction_type = 'read'
              OR (
                ui.interaction_type = 'open'
                AND COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.already_read'), 0) = 0
              )
            )
            AND ${ACTIVE_INTERACTION_PREDICATE}
        ) AS had_interaction
    `,
    )
    .get(articleId, articleId) as
    { had_history: number; had_interaction: number } | undefined;
  return Boolean(row?.had_history || row?.had_interaction);
}

function hadPriorVisibleStreamState(
  db: Database.Database,
  articleId: string,
): boolean {
  const row = db
    .prepare(
      `
      SELECT
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.hidden') = 0
            AND COALESCE(json_extract(ash.before_state, '$.rejected'), 0) = 0
            AND COALESCE(json_extract(ash.before_state, '$.thumbsDown'), 0) = 0
            AND ash.undone_at IS NULL
        ) AS had_history,
        EXISTS (
          SELECT 1
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND (
              (
                ui.interaction_type IN ('hide', 'thumbs_down', 'reject')
                AND COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.reason'), '') != 'preference_model'
              )
              OR (
                ui.interaction_type = 'open'
                AND COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.hide_on_open'), 0) = 1
              )
            )
            AND ${ACTIVE_INTERACTION_PREDICATE}
        ) AS had_interaction,
        EXISTS (
          SELECT 1
          FROM user_interactions pref
          WHERE pref.article_id = ?
            AND pref.interaction_type = 'hide'
            AND COALESCE(json_extract(CASE WHEN json_valid(pref.metadata) THEN pref.metadata ELSE '{}' END, '$.auto'), 0) = 1
            AND json_extract(CASE WHEN json_valid(pref.metadata) THEN pref.metadata ELSE '{}' END, '$.reason') = 'preference_model'
            AND COALESCE(json_extract(CASE WHEN json_valid(pref.metadata) THEN pref.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
            AND NOT EXISTS (
              SELECT 1
              FROM user_interactions restore_ui
              WHERE restore_ui.article_id = pref.article_id
                AND restore_ui.interaction_type IN ('unhide', 'restore', 'unreject', 'boost')
                AND restore_ui.timestamp >= pref.timestamp
                AND COALESCE(json_extract(CASE WHEN json_valid(restore_ui.metadata) THEN restore_ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
            )
        ) AS has_unrestored_pref_hide
    `,
    )
    .get(articleId, articleId, articleId) as
    | {
        had_history: number;
        had_interaction: number;
        has_unrestored_pref_hide: number;
      }
    | undefined;
  if (!row || row.has_unrestored_pref_hide) {
    return false;
  }
  return Boolean(row.had_history || row.had_interaction);
}

function canAnchorStreamTarget(
  db: Database.Database,
  articleId: string,
  target: {
    read: number;
    hidden: number;
    rejected?: number;
    thumbs_down: number;
    cleared_at: number | null;
  },
  options: { unreadOnly: boolean },
): boolean {
  if (target.cleared_at !== null) {
    return false;
  }
  if (
    (target.hidden !== 0 ||
      Boolean(target.rejected) ||
      target.thumbs_down !== 0) &&
    !hadPriorVisibleStreamState(db, articleId)
  ) {
    return false;
  }
  if (
    options.unreadOnly &&
    target.read !== 0 &&
    !hadPriorUnreadStreamState(db, articleId)
  ) {
    return false;
  }
  return true;
}

function resolvePreOpenRankedContext(
  db: Database.Database,
  articleId: string,
  targetRead: number,
): { preOpenRead: number; scoreWatermark: number | undefined } {
  if (targetRead === 0 || !hadPriorUnreadStreamState(db, articleId)) {
    return { preOpenRead: targetRead, scoreWatermark: undefined };
  }

  const row = db
    .prepare(
      `
      WITH bounds AS (
        SELECT COALESCE(
          (
            SELECT MAX(id)
            FROM article_score_history
            WHERE article_id = ?
              AND reason = 'unread'
          ),
          0
        ) AS last_unread_id
      )
      SELECT COALESCE(
        (
          SELECT sh.base_watermark
          FROM article_score_history sh, bounds
          WHERE sh.id > bounds.last_unread_id
            AND (sh.article_id = ? OR sh.trigger_article_id = ?)
            AND sh.reason IN ('open', 'read')
          ORDER BY sh.id ASC
          LIMIT 1
        ),
        (
          SELECT sh.base_watermark
          FROM article_score_history sh, bounds
          WHERE sh.id > bounds.last_unread_id
            AND sh.article_id = ?
            AND sh.reason IN ('thumbs_up', 'boost', 'save', 'thumbs_down', 'hide', 'hide_on_open')
          ORDER BY sh.id ASC
          LIMIT 1
        )
      ) AS pre_open_watermark
    `,
    )
    .get(articleId, articleId, articleId, articleId) as
    { pre_open_watermark: number | null } | undefined;

  const candidateWatermark = row?.pre_open_watermark;
  const scoreWatermark =
    typeof candidateWatermark === 'number' &&
    Number.isSafeInteger(candidateWatermark) &&
    candidateWatermark >= 0 &&
    getScoreHistoryWatermark(db) > candidateWatermark
      ? candidateWatermark
      : undefined;

  return {
    preOpenRead: 0,
    scoreWatermark,
  };
}

function singleFeedNeighbors(
  db: Database.Database,
  article: ArticleNeighborSeed,
): ArticleNeighbors {
  const target = db
    .prepare(
      `
      SELECT read,
             hidden,
             rejected,
             thumbs_down,
             cleared_at,
             ${effectiveTimestampExpression('')} AS ts
      FROM articles
      WHERE id = ? AND feed_id = ?
    `,
    )
    .get(article.id, article.feed_id) as
    | {
        read: number;
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
        ts: number;
      }
    | undefined;
  if (
    !target ||
    !canAnchorStreamTarget(db, article.id, target, { unreadOnly: false })
  ) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles',
    whereClause:
      'feed_id = ? AND hidden = 0 AND COALESCE(rejected, 0) = 0 AND thumbs_down = 0 AND cleared_at IS NULL',
    whereParams: [article.feed_id],
    sortExpr: effectiveTimestampExpression(''),
    idExpr: 'id',
    targetSortValue: target.ts,
    articleId: article.id,
  });
}

function queryGlobalStreamNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    category: string;
    sort: ArticleSort;
    unreadOnly: boolean;
  },
): ArticleNeighbors {
  const normalizedCategory = normalizeCategory(options.category);

  if (options.sort === 'newest' || options.sort === 'oldest') {
    const targetWhereParts = ['a.id = ?', 'f.enabled = 1'];
    const targetParams: Array<string | number> = [articleId];
    if (normalizedCategory) {
      targetWhereParts.push('normalize_category(f.category) = ?');
      targetParams.push(normalizedCategory);
    }

    const target = db
      .prepare(
        `
        SELECT a.read,
               a.hidden,
               a.rejected,
               a.thumbs_down,
               a.cleared_at,
               ${effectiveTimestampExpression('a')} AS ts
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${targetWhereParts.join(' AND ')}
      `,
      )
      .get(...targetParams) as
      | {
          read: number;
          hidden: number;
          rejected: number;
          thumbs_down: number;
          cleared_at: number | null;
          ts: number;
        }
      | undefined;
    if (
      !target ||
      !canAnchorStreamTarget(db, articleId, target, {
        unreadOnly: options.unreadOnly,
      })
    ) {
      return { previous: null, next: null };
    }

    const { whereClause, params: whereParams } = buildGlobalStreamFilter({
      category: normalizedCategory,
      unreadOnly: options.unreadOnly,
    });

    return queryKeysetNeighbors(db, {
      fromClause: 'articles a CROSS JOIN feeds f ON f.id = a.feed_id',
      whereClause,
      whereParams,
      sortExpr: effectiveTimestampExpression('a'),
      idExpr: 'a.id',
      targetSortValue: target.ts,
      articleId,
      ascending: options.sort === 'oldest',
    });
  }

  const targetWhereParts = ['target.id = ?', 'f.enabled = 1'];
  const targetParams: Array<string | number> = [articleId];
  if (normalizedCategory) {
    targetWhereParts.push('normalize_category(f.category) = ?');
    targetParams.push(normalizedCategory);
  }

  const target = db
    .prepare(
      `
      SELECT target.id,
             target.feed_id,
             target.read,
             target.hidden,
             target.rejected,
             target.thumbs_down,
             target.cleared_at,
             ${rankingOrderExpression('target')} AS rank_score,
             ${effectiveTimestampExpression('target')} AS effective_ts
      FROM articles target
      JOIN feeds f ON f.id = target.feed_id
      WHERE ${targetWhereParts.join(' AND ')}
    `,
    )
    .get(...targetParams) as
    | {
        id: string;
        feed_id: string;
        read: number;
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
        rank_score: number;
        effective_ts: number;
      }
    | undefined;
  if (
    !target ||
    !canAnchorStreamTarget(db, articleId, target, {
      unreadOnly: options.unreadOnly,
    })
  ) {
    return { previous: null, next: null };
  }

  const { preOpenRead, scoreWatermark } = resolvePreOpenRankedContext(
    db,
    articleId,
    target.read,
  );
  const targetRankScore =
    scoreWatermark !== undefined
      ? Number(
          (
            db
              .prepare(
                `SELECT ${rankingOrderExpression('target', undefined, scoreWatermark)} AS rank_score FROM articles target WHERE target.id = ?`,
              )
              .get(articleId) as { rank_score: number } | undefined
          )?.rank_score ?? target.rank_score,
        )
      : target.rank_score;

  const { whereClause, params: whereParams } = buildGlobalStreamFilter({
    category: normalizedCategory,
    unreadOnly: options.unreadOnly,
  });
  const partitionRead = options.unreadOnly ? 0 : preOpenRead;
  const diversityCte = buildFeedDiversityCte(whereClause, {
    partitionBy: options.unreadOnly ? 'a.feed_id' : 'a.feed_id, a.read',
    scoreWatermark,
  });

  const row = db
    .prepare(
      `
      WITH ${diversityCte},
      scored_articles AS (
        SELECT id,
               feed_id,
               read,
               rank_score,
               ${effectiveTimestampExpression('')} AS effective_ts,
               ${diversifiedScoreExpression()} AS effective_score
        FROM ranked_article_ids
      ),
      anchor AS (
        SELECT (? - MIN(COUNT(*) * 2.5, 15.0)) AS anchor_score,
               ? AS anchor_ts
        FROM scored_articles s
        WHERE s.feed_id = ?
          AND ${options.unreadOnly ? '1 = 1' : 's.read = ?'}
          AND s.id != ?
          AND (s.rank_score, s.effective_ts, s.id) > (?, ?, ?)
      )
      SELECT
        (
          SELECT s.id
          FROM scored_articles s, anchor
          WHERE s.id != ?
            AND (s.effective_score, s.effective_ts, s.id)
              > (anchor.anchor_score, anchor.anchor_ts, ?)
          ORDER BY s.effective_score ASC, s.effective_ts ASC, s.id ASC
          LIMIT 1
        ) AS previous_id,
        (
          SELECT s.id
          FROM scored_articles s, anchor
          WHERE s.id != ?
            AND (s.effective_score, s.effective_ts, s.id)
              < (anchor.anchor_score, anchor.anchor_ts, ?)
          ORDER BY s.effective_score DESC, s.effective_ts DESC, s.id DESC
          LIMIT 1
        ) AS next_id
    `,
    )
    .get(
      ...whereParams,
      targetRankScore,
      target.effective_ts,
      target.feed_id,
      ...(options.unreadOnly ? [] : [partitionRead]),
      articleId,
      targetRankScore,
      target.effective_ts,
      articleId,
      articleId,
      articleId,
      articleId,
      articleId,
    ) as { previous_id: string | null; next_id: string | null } | undefined;

  return {
    previous: row?.previous_id ?? null,
    next: row?.next_id ?? null,
  };
}

function queryFeedStreamNeighbors(
  db: Database.Database,
  articleId: string,
  feedId: string,
  options: {
    showHiddenContent: boolean;
    unreadOnly: boolean;
    sort: ArticleSort;
  },
): ArticleNeighbors {
  if (options.showHiddenContent) {
    const now = Date.now();
    const unreadPredicate = options.unreadOnly ? 'AND a.read = 0' : '';
    const scoreExpr =
      options.sort === 'ranked' ? rankingOrderExpression('a', now) : '0.0';
    const orderBy =
      options.sort === 'oldest'
        ? `effective_ts ASC, a.id ASC`
        : options.sort === 'newest'
          ? `effective_ts DESC, a.id DESC`
          : `effective_score DESC, effective_ts DESC, a.id DESC`;

    const liveRows = db
      .prepare(
        `
        SELECT a.id,
               ${effectiveTimestampExpression('a')} AS effective_ts,
               ${scoreExpr} AS effective_score
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.feed_id = ?
          AND ${buildAutoHiddenWhereClause('a')}
          ${unreadPredicate}
        ORDER BY ${orderBy}
      `,
      )
      .all(feedId) as Array<{
      id: string;
      effective_ts: number;
      effective_score: number;
    }>;

    const liveIndex = liveRows.findIndex((row) => row.id === articleId);
    if (liveIndex >= 0) {
      return {
        previous: liveIndex > 0 ? liveRows[liveIndex - 1]!.id : null,
        next:
          liveIndex + 1 < liveRows.length ? liveRows[liveIndex + 1]!.id : null,
      };
    }

    const target = db
      .prepare(
        `
        SELECT a.id,
               ${effectiveTimestampExpression('a')} AS effective_ts,
               ${scoreExpr} AS effective_score
        FROM articles a
        WHERE a.id = ?
          AND a.feed_id = ?
          AND EXISTS (
            SELECT 1
            FROM user_interactions ui
            WHERE ui.article_id = a.id
              AND ui.interaction_type = 'hide'
              AND COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.auto'), 0) = 1
              AND json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.reason') = 'preference_model'
              AND ${ACTIVE_INTERACTION_PREDICATE}
          )
      `,
      )
      .get(articleId, feedId) as
      { id: string; effective_ts: number; effective_score: number } | undefined;
    if (!target || liveRows.length === 0) {
      return { previous: null, next: null };
    }

    // Returns negative if `left` comes before `right` in the stream order.
    const compareInStreamOrder = (
      left: { id: string; effective_ts: number; effective_score: number },
      right: { id: string; effective_ts: number; effective_score: number },
    ): number => {
      if (options.sort === 'ranked') {
        if (left.effective_score !== right.effective_score) {
          return right.effective_score - left.effective_score;
        }
        if (left.effective_ts !== right.effective_ts) {
          return right.effective_ts - left.effective_ts;
        }
        return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
      }
      const dir = options.sort === 'oldest' ? 1 : -1;
      if (left.effective_ts !== right.effective_ts) {
        return dir * (left.effective_ts - right.effective_ts);
      }
      return dir * (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    };

    let previous: string | null = null;
    let next: string | null = null;
    for (const row of liveRows) {
      const cmp = compareInStreamOrder(row, target);
      if (cmp < 0) {
        previous = row.id;
      } else if (cmp > 0) {
        next = row.id;
        break;
      }
    }
    return { previous, next };
  }

  if (options.sort === 'newest' || options.sort === 'oldest') {
    const target = db
      .prepare(
        `
        SELECT a.read,
               a.hidden,
               a.rejected,
               a.thumbs_down,
               a.cleared_at,
               ${effectiveTimestampExpression('a')} AS ts
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.id = ? AND a.feed_id = ?
      `,
      )
      .get(articleId, feedId) as
      | {
          read: number;
          hidden: number;
          rejected: number;
          thumbs_down: number;
          cleared_at: number | null;
          ts: number;
        }
      | undefined;
    if (
      !target ||
      !canAnchorStreamTarget(db, articleId, target, {
        unreadOnly: options.unreadOnly,
      })
    ) {
      return { previous: null, next: null };
    }

    const whereParts = [
      'a.hidden = 0',
      'COALESCE(a.rejected, 0) = 0',
      'a.thumbs_down = 0',
      'a.cleared_at IS NULL',
      'a.feed_id = ?',
    ];
    if (options.unreadOnly) {
      whereParts.push('a.read = 0');
    }

    return queryKeysetNeighbors(db, {
      fromClause: 'articles a CROSS JOIN feeds f ON f.id = a.feed_id',
      whereClause: whereParts.join(' AND '),
      whereParams: [feedId],
      sortExpr: effectiveTimestampExpression('a'),
      idExpr: 'a.id',
      targetSortValue: target.ts,
      articleId,
      ascending: options.sort === 'oldest',
    });
  }

  return queryRankedFeedKeysetNeighbors(db, {
    articleId,
    feedId,
    unreadOnly: options.unreadOnly,
    scoreExpr: rankingOrderExpression('a'),
    targetScoreExpr: rankingOrderExpression('target'),
    timestampExpr: effectiveTimestampExpression('a'),
    targetTimestampExpr: effectiveTimestampExpression('target'),
    resolveScoreExpressions: (target) => {
      const { scoreWatermark } = resolvePreOpenRankedContext(
        db,
        articleId,
        target.read,
      );
      return {
        scoreExpr: rankingOrderExpression('a', undefined, scoreWatermark),
        targetScoreExpr: rankingOrderExpression(
          'target',
          undefined,
          scoreWatermark,
        ),
      };
    },
    canAnchorRemovedTarget: (target) =>
      canAnchorStreamTarget(db, articleId, target, {
        unreadOnly: options.unreadOnly,
      }),
  });
}

function recoverPriorSavedTimestamp(
  db: Database.Database,
  articleId: string,
  fallbackFetchedAt: number,
): number | null {
  const row = db
    .prepare(
      `
      SELECT
        (
          SELECT CAST(json_extract(ash.before_state, '$.savedAt') AS INTEGER)
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.saved') = 1
            AND ash.undone_at IS NULL
          ORDER BY ash.created_at DESC, ash.rowid DESC
          LIMIT 1
        ) AS history_saved_at,
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.saved') = 1
            AND ash.undone_at IS NULL
        ) AS had_saved_history,
        (
          SELECT ui.timestamp
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND ui.interaction_type IN ('save', 'unsave')
            AND ${ACTIVE_INTERACTION_PREDICATE}
          ORDER BY ui.timestamp DESC, ui.rowid DESC
          LIMIT 1
        ) AS interaction_saved_at
    `,
    )
    .get(articleId, articleId, articleId) as
    | {
        history_saved_at: number | null;
        had_saved_history: number;
        interaction_saved_at: number | null;
      }
    | undefined;

  if (!row) return null;
  if (row.had_saved_history || row.interaction_saved_at !== null) {
    return (
      row.history_saved_at ?? row.interaction_saved_at ?? fallbackFetchedAt
    );
  }
  return null;
}

function querySavedNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    unreadOnly?: boolean;
    sort?: ArticleSort;
  } = {},
): ArticleNeighbors {
  const unreadOnly = Boolean(options.unreadOnly);
  const sort = options.sort ?? 'newest';

  if (sort === 'ranked') {
    const nowMs = Date.now();
    const targetScoreExpr = rankingScoreExpression('target', nowMs);
    const tsExpr = savedTimestampExpression('a');
    const target = db
      .prepare(
        `
        SELECT target.saved,
               target.read,
               target.saved_at,
               target.fetched_at,
               ${targetScoreExpr} AS rank_score,
               ${savedTimestampExpression('target')} AS ts
        FROM articles target
        JOIN feeds f ON f.id = target.feed_id
        WHERE target.id = ?
      `,
      )
      .get(articleId) as
      | {
          saved: number;
          read: number;
          saved_at: number | null;
          fetched_at: number;
          rank_score: number;
          ts: number;
        }
      | undefined;
    if (!target) {
      return { previous: null, next: null };
    }

    let effectiveSavedAt: number | null = target.saved ? target.ts : null;
    if (effectiveSavedAt === null) {
      effectiveSavedAt =
        target.saved_at ??
        recoverPriorSavedTimestamp(db, articleId, target.fetched_at);
    }
    if (effectiveSavedAt === null) {
      return { previous: null, next: null };
    }
    if (
      unreadOnly &&
      target.read !== 0 &&
      !hadPriorUnreadStreamState(db, articleId)
    ) {
      return { previous: null, next: null };
    }

    const { scoreWatermark } = resolvePreOpenRankedContext(
      db,
      articleId,
      target.read,
    );
    const targetRankScore =
      scoreWatermark !== undefined
        ? Number(
            (
              db
                .prepare(
                  `SELECT ${rankingScoreExpression('target', nowMs, scoreWatermark)} AS rank_score FROM articles target WHERE target.id = ?`,
                )
                .get(articleId) as { rank_score: number } | undefined
            )?.rank_score ?? target.rank_score,
          )
        : target.rank_score;
    const scoreExpr = rankingScoreExpression('a', nowMs, scoreWatermark);

    const whereClause = unreadOnly
      ? 'a.saved = 1 AND +a.read = 0'
      : 'a.saved = 1';
    const row = db
      .prepare(
        `
        SELECT
          (
            SELECT a.id
            FROM articles a
            CROSS JOIN feeds f ON f.id = a.feed_id
            WHERE ${whereClause}
              AND a.id != ?
              AND (${scoreExpr}, ${tsExpr}, a.id) > (?, ?, ?)
            ORDER BY ${scoreExpr} ASC, ${tsExpr} ASC, a.id ASC
            LIMIT 1
          ) AS previous_id,
          (
            SELECT a.id
            FROM articles a
            CROSS JOIN feeds f ON f.id = a.feed_id
            WHERE ${whereClause}
              AND a.id != ?
              AND (${scoreExpr}, ${tsExpr}, a.id) < (?, ?, ?)
            ORDER BY ${scoreExpr} DESC, ${tsExpr} DESC, a.id DESC
            LIMIT 1
          ) AS next_id
      `,
      )
      .get(
        articleId,
        targetRankScore,
        effectiveSavedAt,
        articleId,
        articleId,
        targetRankScore,
        effectiveSavedAt,
        articleId,
      ) as { previous_id: string | null; next_id: string | null } | undefined;

    return {
      previous: row?.previous_id ?? null,
      next: row?.next_id ?? null,
    };
  }

  const target = db
    .prepare(
      `
      SELECT a.saved,
             a.read,
             a.saved_at,
             a.fetched_at,
             ${savedTimestampExpression('a')} AS ts
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ?
    `,
    )
    .get(articleId) as
    | {
        saved: number;
        read: number;
        saved_at: number | null;
        fetched_at: number;
        ts: number;
      }
    | undefined;
  if (!target) {
    return { previous: null, next: null };
  }

  let effectiveSavedAt: number | null = target.saved ? target.ts : null;
  if (effectiveSavedAt === null) {
    effectiveSavedAt =
      target.saved_at ??
      recoverPriorSavedTimestamp(db, articleId, target.fetched_at);
  }
  if (effectiveSavedAt === null) {
    return { previous: null, next: null };
  }
  if (
    unreadOnly &&
    target.read !== 0 &&
    !hadPriorUnreadStreamState(db, articleId)
  ) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles a CROSS JOIN feeds f ON f.id = a.feed_id',
    whereClause: unreadOnly ? 'a.saved = 1 AND +a.read = 0' : 'a.saved = 1',
    sortExpr: savedTimestampExpression('a'),
    idExpr: 'a.id',
    targetSortValue: effectiveSavedAt,
    articleId,
    ascending: sort === 'oldest',
  });
}

function recoverPriorReadTimestamp(
  db: Database.Database,
  articleId: string,
  fallbackFetchedAt: number,
): number | null {
  const row = db
    .prepare(
      `
      SELECT
        (
          SELECT CAST(json_extract(ash.before_state, '$.readAt') AS INTEGER)
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.read') = 1
            AND ash.undone_at IS NULL
          ORDER BY ash.created_at DESC, ash.rowid DESC
          LIMIT 1
        ) AS history_read_at,
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.read') = 1
            AND ash.undone_at IS NULL
        ) AS had_read_history,
        (
          SELECT ui.timestamp
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND ui.interaction_type IN ('read', 'unread', 'open')
            AND ${ACTIVE_INTERACTION_PREDICATE}
          ORDER BY ui.timestamp DESC, ui.rowid DESC
          LIMIT 1
        ) AS interaction_read_at
    `,
    )
    .get(articleId, articleId, articleId) as
    | {
        history_read_at: number | null;
        had_read_history: number;
        interaction_read_at: number | null;
      }
    | undefined;

  if (!row) return null;
  if (row.had_read_history || row.interaction_read_at !== null) {
    return row.history_read_at ?? row.interaction_read_at ?? fallbackFetchedAt;
  }
  return null;
}

function queryHistoryNeighbors(
  db: Database.Database,
  articleId: string,
): ArticleNeighbors {
  const readExpr = readOrderExpression('a');
  const historyVisibleExpr = buildHistoryVisibleWhereClause('a');
  const target = db
    .prepare(
      `
      SELECT a.read,
             a.read_at,
             a.fetched_at,
             a.hidden,
             a.rejected,
             a.thumbs_down,
             a.cleared_at,
             CASE WHEN ${historyVisibleExpr} THEN 1 ELSE 0 END AS is_visible_history,
             CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS is_pure_hide_on_open,
             ${readExpr} AS ts
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ?
    `,
    )
    .get(articleId) as
    | {
        read: number;
        read_at: number | null;
        fetched_at: number;
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
        is_visible_history: number;
        is_pure_hide_on_open: number;
        ts: number;
      }
    | undefined;
  if (!target || target.cleared_at !== null) {
    return { previous: null, next: null };
  }

  let effectiveReadAt: number | null;
  if (target.is_visible_history) {
    effectiveReadAt = target.ts;
  } else {
    const blockedByVisibility =
      Boolean(target.rejected || target.thumbs_down) ||
      (Boolean(target.hidden) && !target.is_pure_hide_on_open);
    if (blockedByVisibility && !hadPriorVisibleStreamState(db, articleId)) {
      return { previous: null, next: null };
    }
    if (target.read) {
      effectiveReadAt = target.ts;
    } else {
      effectiveReadAt =
        target.read_at ??
        recoverPriorReadTimestamp(db, articleId, target.fetched_at);
    }
  }

  if (effectiveReadAt === null) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles a CROSS JOIN feeds f ON f.id = a.feed_id',
    whereClause: historyVisibleExpr,
    sortExpr: readExpr,
    idExpr: 'a.id',
    targetSortValue: effectiveReadAt,
    articleId,
  });
}

function matchesPriorRecoveryScope(
  priorReason: HideReason,
  priorHidden: boolean,
  priorRejected: boolean,
  effectiveReason: RecoveryReasonFilter | null,
  kind: RecoveryKind | undefined,
): boolean {
  if (effectiveReason === 'actionable') {
    return priorReason !== 'hide_on_open';
  }
  if (effectiveReason && effectiveReason !== 'all') {
    return priorReason === effectiveReason;
  }
  if (!effectiveReason && kind === 'hidden') {
    return priorHidden;
  }
  if (!effectiveReason && kind === 'rejected') {
    return priorRejected;
  }
  return priorHidden || priorRejected;
}

function recoverPriorRecoveryTimestamp(
  db: Database.Database,
  articleId: string,
  effectiveReason: RecoveryReasonFilter | null,
  kind: RecoveryKind | undefined,
  fallbackFetchedAt: number,
): number | null {
  const historyRow = db
    .prepare(
      `
      SELECT ash.operation_id,
             ash.created_at,
             CAST(json_extract(ash.before_state, '$.hidden') AS INTEGER) AS prior_hidden,
             CAST(json_extract(ash.before_state, '$.rejected') AS INTEGER) AS prior_rejected,
             CAST(json_extract(ash.before_state, '$.thumbsDown') AS INTEGER) AS prior_thumbs_down,
             COALESCE(
               CAST(json_extract(ash.before_state, '$.hiddenAt') AS INTEGER),
               CAST(json_extract(ash.before_state, '$.rejectedAt') AS INTEGER)
             ) AS history_ts
      FROM article_state_history ash
      WHERE ash.article_id = ?
        AND json_valid(ash.before_state) = 1
        AND (
          json_extract(ash.before_state, '$.hidden') = 1
          OR json_extract(ash.before_state, '$.rejected') = 1
          OR json_extract(ash.before_state, '$.thumbsDown') = 1
        )
        AND ash.undone_at IS NULL
      ORDER BY ash.created_at DESC, ash.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    | {
        operation_id: string;
        created_at: number;
        prior_hidden: number | null;
        prior_rejected: number | null;
        prior_thumbs_down: number | null;
        history_ts: number | null;
      }
    | undefined;

  if (historyRow) {
    const priorHidden = Boolean(historyRow.prior_hidden);
    const priorRejected = Boolean(
      historyRow.prior_rejected || historyRow.prior_thumbs_down,
    );
    let priorReason: HideReason = 'manual_hide';
    if (priorRejected) {
      priorReason = 'rejected';
    } else {
      const priorUi = db
        .prepare(
          `
          SELECT ui.interaction_type,
                 COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.auto'), 0) AS is_auto,
                 json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.reason') AS auto_reason,
                 COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.hide_on_open'), 0) AS is_hide_on_open
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND (
              ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
              OR (
                ui.interaction_type = 'open'
                AND COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.hide_on_open'), 0) = 1
              )
            )
            AND ui.timestamp <= ?
            AND (
              ${ACTIVE_INTERACTION_PREDICATE}
              OR COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.undo_operation_id'), '') = ?
            )
          ORDER BY ui.timestamp DESC, ui.rowid DESC
          LIMIT 1
        `,
        )
        .get(articleId, historyRow.created_at, historyRow.operation_id) as
        | {
            interaction_type: string;
            is_auto: number;
            auto_reason: string | null;
            is_hide_on_open: number;
          }
        | undefined;
      if (priorUi?.interaction_type === 'open' && priorUi.is_hide_on_open) {
        priorReason = 'hide_on_open';
      } else if (
        priorUi &&
        priorUi.interaction_type === 'hide' &&
        priorUi.is_auto
      ) {
        priorReason =
          priorUi.auto_reason === 'preference_model'
            ? 'preference_model'
            : 'hide_on_open';
      }
    }

    if (
      matchesPriorRecoveryScope(
        priorReason,
        priorHidden,
        priorRejected,
        effectiveReason,
        kind,
      )
    ) {
      return historyRow.history_ts ?? fallbackFetchedAt;
    }
    return null;
  }

  const unhideRow = db
    .prepare(
      `
      SELECT ui.timestamp
      FROM user_interactions ui
      WHERE ui.article_id = ?
        AND ui.interaction_type IN ('unhide', 'restore', 'unreject', 'boost')
        AND ${ACTIVE_INTERACTION_PREDICATE}
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as { timestamp: number } | undefined;
  if (!unhideRow) {
    return null;
  }

  const priorVisibilityRow = db
    .prepare(
      `
      SELECT ui.interaction_type,
             ui.timestamp,
             COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.auto'), 0) AS is_auto,
             json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.reason') AS auto_reason,
             COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.hide_on_open'), 0) AS is_hide_on_open
      FROM user_interactions ui
      WHERE ui.article_id = ?
        AND (
          ui.interaction_type IN ('hide', 'thumbs_down', 'reject')
          OR (
            ui.interaction_type = 'open'
            AND COALESCE(json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.hide_on_open'), 0) = 1
          )
        )
        AND ui.timestamp <= ?
        AND (
          ${ACTIVE_INTERACTION_PREDICATE}
          OR json_extract(${ACTIVE_UI_METADATA_EXPR}, '$.undo_operation_id') IS NULL
        )
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId, unhideRow.timestamp) as
    | {
        interaction_type: string;
        timestamp: number;
        is_auto: number;
        auto_reason: string | null;
        is_hide_on_open: number;
      }
    | undefined;
  if (!priorVisibilityRow) {
    return null;
  }

  const priorRejected =
    priorVisibilityRow.interaction_type === 'thumbs_down' ||
    priorVisibilityRow.interaction_type === 'reject';
  const priorHidden = true;
  const priorReason: HideReason = priorRejected
    ? 'rejected'
    : priorVisibilityRow.interaction_type === 'open' &&
        priorVisibilityRow.is_hide_on_open
      ? 'hide_on_open'
      : priorVisibilityRow.is_auto
        ? priorVisibilityRow.auto_reason === 'preference_model'
          ? 'preference_model'
          : 'hide_on_open'
        : 'manual_hide';

  if (
    !matchesPriorRecoveryScope(
      priorReason,
      priorHidden,
      priorRejected,
      effectiveReason,
      kind,
    )
  ) {
    return null;
  }

  return priorVisibilityRow.timestamp ?? fallbackFetchedAt;
}

function queryRecoveryNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    reason?: RecoveryReasonFilter;
    kind?: RecoveryKind;
    feedId?: string | null;
    q?: string;
  } = {},
): ArticleNeighbors {
  let parsedSearch: ParsedSearchQuery | null = null;
  if (options.q !== undefined && options.q.trim() !== '') {
    try {
      parsedSearch = parseSearchQuery(options.q);
    } catch {
      return { previous: null, next: null };
    }
  }

  const effectiveReason: RecoveryReasonFilter | null =
    options.reason ?? (options.kind ? null : 'actionable');
  const feedId = options.feedId?.trim() || undefined;
  const targetSearchClauses = parsedSearch
    ? appendSearchFilterClauses(parsedSearch, {
        anchorArticleId: articleId,
        constrainToVisibleStream: false,
      })
    : { searchJoin: '', whereParts: [], params: [], hasPositiveFts: false };
  const neighborSearchClauses = parsedSearch
    ? appendSearchFilterClauses(parsedSearch, {
        constrainToVisibleStream: false,
      })
    : { searchJoin: '', whereParts: [], params: [], hasPositiveFts: false };
  const fromClause = `articles a JOIN feeds f ON f.id = a.feed_id${targetSearchClauses.searchJoin ? ` ${targetSearchClauses.searchJoin}` : ''}`;

  const structuralWhereParts = ['a.id = ?'];
  const structuralParams: Array<string | number> = [articleId];
  if (feedId) {
    structuralWhereParts.push('a.feed_id = ?');
    structuralParams.push(feedId);
  }
  structuralWhereParts.push(...targetSearchClauses.whereParts);
  structuralParams.push(...targetSearchClauses.params);

  const hideReasonExpr = buildRecoveryHideReasonExpression('a');
  const selectHideReason =
    effectiveReason && effectiveReason !== 'all'
      ? `, (${hideReasonExpr}) AS hide_reason`
      : '';

  const target = db
    .prepare(
      `
      SELECT a.hidden,
             a.rejected,
             a.thumbs_down,
             a.cleared_at,
             a.fetched_at,
             ${RECOVERY_TIMESTAMP_EXPR} AS ts${selectHideReason}
      FROM ${fromClause}
      WHERE ${structuralWhereParts.join(' AND ')}
    `,
    )
    .get(...structuralParams) as
    | {
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
        fetched_at: number;
        ts: number;
        hide_reason?: HideReason;
      }
    | undefined;
  if (!target) {
    return { previous: null, next: null };
  }

  const isCurrentlyInRecovery =
    target.cleared_at === null &&
    Boolean(target.hidden || target.rejected || target.thumbs_down);

  let targetTimestamp: number | null;
  if (isCurrentlyInRecovery) {
    if (
      effectiveReason === 'actionable' &&
      target.hide_reason === 'hide_on_open'
    ) {
      return { previous: null, next: null };
    }
    if (
      effectiveReason &&
      effectiveReason !== 'all' &&
      effectiveReason !== 'actionable' &&
      target.hide_reason !== effectiveReason
    ) {
      return { previous: null, next: null };
    }
    if (!effectiveReason && options.kind === 'hidden' && !target.hidden) {
      return { previous: null, next: null };
    }
    if (
      !effectiveReason &&
      options.kind === 'rejected' &&
      !target.rejected &&
      !target.thumbs_down
    ) {
      return { previous: null, next: null };
    }
    targetTimestamp = target.ts;
  } else if (target.cleared_at !== null) {
    return { previous: null, next: null };
  } else {
    targetTimestamp = recoverPriorRecoveryTimestamp(
      db,
      articleId,
      effectiveReason,
      options.kind,
      target.fetched_at,
    );
  }

  if (targetTimestamp === null) {
    return { previous: null, next: null };
  }

  const baseRecoveryPredicate =
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)';
  const neighborWhereParts = ['a.cleared_at IS NULL', baseRecoveryPredicate];
  const neighborParams: Array<string | number> = [];

  if (feedId) {
    neighborWhereParts.push('a.feed_id = ?');
    neighborParams.push(feedId);
  }
  neighborWhereParts.push(...neighborSearchClauses.whereParts);
  neighborParams.push(...neighborSearchClauses.params);

  if (effectiveReason === 'actionable') {
    neighborWhereParts.push(`(${hideReasonExpr}) != 'hide_on_open'`);
  } else if (effectiveReason && effectiveReason !== 'all') {
    neighborWhereParts.push(`(${hideReasonExpr}) = ?`);
    neighborParams.push(effectiveReason);
  } else if (!effectiveReason && options.kind === 'hidden') {
    neighborWhereParts.push('a.hidden = 1');
  } else if (!effectiveReason && options.kind === 'rejected') {
    neighborWhereParts.push('(a.rejected = 1 OR a.thumbs_down = 1)');
  }

  const neighborFromClause = neighborSearchClauses.hasPositiveFts
    ? `articles a JOIN feeds f ON f.id = a.feed_id${neighborSearchClauses.searchJoin ? ` ${neighborSearchClauses.searchJoin}` : ''}`
    : `articles a CROSS JOIN feeds f ON f.id = a.feed_id${neighborSearchClauses.searchJoin ? ` ${neighborSearchClauses.searchJoin}` : ''}`;

  return queryKeysetNeighbors(db, {
    fromClause: neighborFromClause,
    whereClause: neighborWhereParts.join(' AND '),
    whereParams: neighborParams,
    sortExpr: RECOVERY_TIMESTAMP_EXPR,
    idExpr: 'a.id',
    targetSortValue: targetTimestamp,
    articleId,
  });
}

export function resolveStreamNeighbors(
  db: Database.Database,
  article: ArticleNeighborSeed,
  rawFrom: string | null | undefined,
): { returnPath: string; neighbors: ArticleNeighbors } {
  const validFrom = validateStreamOrigin(rawFrom);
  if (!validFrom) {
    return {
      returnPath: '/',
      neighbors: singleFeedNeighbors(db, article),
    };
  }

  const fromUrl = new URL(validFrom, INTERNAL_ORIGIN);
  const pathname = fromUrl.pathname;

  if (pathname === '/' || pathname === '/today') {
    const rawSort = fromUrl.searchParams.get('sort');
    const fallbackSort =
      rawSort === null
        ? getGlobalStreamDefaults(db).defaultArticleSort
        : 'ranked';
    return {
      returnPath: validFrom,
      neighbors: queryGlobalStreamNeighbors(db, article.id, {
        category: normalizeCategory(fromUrl.searchParams.get('category')),
        sort: parseArticleSort(rawSort, fallbackSort),
        unreadOnly: false,
      }),
    };
  }

  if (pathname === '/inbox') {
    const rawSort = fromUrl.searchParams.get('sort');
    const fallbackSort =
      rawSort === null
        ? getGlobalStreamDefaults(db).defaultArticleSort
        : 'ranked';
    return {
      returnPath: validFrom,
      neighbors: queryGlobalStreamNeighbors(db, article.id, {
        category: normalizeCategory(fromUrl.searchParams.get('category')),
        sort: parseArticleSort(rawSort, fallbackSort),
        unreadOnly: true,
      }),
    };
  }

  const feedMatch = pathname.match(/^\/feeds\/([^/]+)$/);
  if (feedMatch) {
    let feedId = feedMatch[1];
    try {
      feedId = decodeURIComponent(feedId);
    } catch {
      // Keep raw segment if malformed percent-encoding was passed.
    }
    const rawSort = fromUrl.searchParams.get('sort');
    const rawUnread = fromUrl.searchParams.get('unread');
    const defaults =
      rawSort === null || rawUnread === null
        ? getGlobalStreamDefaults(db)
        : null;
    return {
      returnPath: validFrom,
      neighbors: queryFeedStreamNeighbors(db, article.id, feedId, {
        showHiddenContent: fromUrl.searchParams.get('showHidden') === '1',
        unreadOnly: resolveFeedUnreadOnly(
          rawUnread,
          defaults?.defaultFeedFilter ?? 'all',
        ),
        sort: parseArticleSort(
          rawSort,
          defaults?.defaultArticleSort ?? 'ranked',
        ),
      }),
    };
  }

  if (pathname === '/saved') {
    return {
      returnPath: validFrom,
      neighbors: querySavedNeighbors(db, article.id, {
        unreadOnly: fromUrl.searchParams.get('unread') === '1',
        sort: parseSavedArticleSort(fromUrl.searchParams.get('sort')),
      }),
    };
  }

  if (pathname === '/history') {
    return {
      returnPath: validFrom,
      neighbors: queryHistoryNeighbors(db, article.id),
    };
  }

  if (pathname === '/recovery') {
    const rawReason = fromUrl.searchParams.get('reason')?.trim().toLowerCase();
    const reason =
      rawReason &&
      RECOVERY_REASON_FILTERS.includes(rawReason as RecoveryReasonFilter)
        ? (rawReason as RecoveryReasonFilter)
        : undefined;
    const rawKind = fromUrl.searchParams.get('kind')?.trim().toLowerCase();
    const kind: RecoveryKind | undefined =
      rawKind === 'all' || rawKind === 'hidden' || rawKind === 'rejected'
        ? rawKind
        : undefined;
    return {
      returnPath: validFrom,
      neighbors: queryRecoveryNeighbors(db, article.id, {
        reason,
        kind,
        feedId: fromUrl.searchParams.get('feedId'),
        q: fromUrl.searchParams.get('q') ?? undefined,
      }),
    };
  }

  if (pathname === '/search') {
    return {
      returnPath: validFrom,
      neighbors: findSearchNeighbors(article.id, {
        query:
          fromUrl.searchParams.get('q') ||
          fromUrl.searchParams.get('query') ||
          '',
        sort: fromUrl.searchParams.get('sort'),
        db,
      }),
    };
  }

  if (pathname === '/digest') {
    const category = fromUrl.searchParams.get('category')?.trim() || null;
    const feedId =
      (
        fromUrl.searchParams.get('feedId') ?? fromUrl.searchParams.get('feed')
      )?.trim() || null;
    const signature = fromUrl.searchParams.get('signature')?.trim() || null;
    const query =
      fromUrl.searchParams.get('q') || fromUrl.searchParams.get('query') || '';
    const clusterId = fromUrl.searchParams.get('cluster') || '';
    const rawAll = fromUrl.searchParams.get('all')?.trim().toLowerCase();
    const showAll = rawAll === '1' || rawAll === 'true';
    const rawDays =
      fromUrl.searchParams.get('days') ??
      fromUrl.searchParams.get('windowDays');
    if (rawDays !== null && rawDays !== '') {
      const trimmed = rawDays.trim();
      const parsedDays = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
      if (
        !Number.isInteger(parsedDays) ||
        parsedDays < CALM_BRIEFING_MIN_DAYS ||
        parsedDays > CALM_BRIEFING_MAX_DAYS
      ) {
        if (!signature) {
          return {
            returnPath: validFrom,
            neighbors: { previous: null, next: null },
          };
        }
        return {
          returnPath: validFrom,
          neighbors: getCachedDigestNeighbors(article.id, {
            windowDays: null,
            category,
            feedId,
            signature,
            query,
            clusterId,
            showAll,
          }),
        };
      }
      return {
        returnPath: validFrom,
        neighbors: getCachedDigestNeighbors(article.id, {
          windowDays: parsedDays,
          category,
          feedId,
          signature,
          query,
          clusterId,
          showAll,
        }),
      };
    }
    return {
      returnPath: validFrom,
      neighbors: getCachedDigestNeighbors(article.id, {
        windowDays:
          signature || category || feedId ? null : WEEKLY_DIGEST_WINDOW_DAYS,
        category,
        feedId,
        signature,
        query,
        clusterId,
        showAll,
      }),
    };
  }

  return {
    returnPath: validFrom,
    neighbors: singleFeedNeighbors(db, article),
  };
}
