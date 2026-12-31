import { getDb } from '#lib/server/db/index.ts';
import { resolveAutoHideAttributionForArticles } from '#lib/server/preferences.ts';
import {
  ArticleCursorError,
  buildArticleCursorWhereClause,
  buildSnapshotSnoozeClause,
  buildSnapshotUnreadClause,
  buildSnapshotVisibleClause,
  chronologicalOrderByClause,
  decodeArticleCursor,
  effectiveTimestampExpression,
  encodeArticleCursor,
  parseArticleSort,
  rankingOrderExpression,
  type ArticleCursor,
  type ArticleSort,
  type SnapshotWatermarks,
} from '#lib/server/ranking.ts';
import {
  captureStateSnapshot,
  getScoreHistoryWatermark,
  getServerStateRevision,
} from '#lib/server/state-revision.ts';
import { readingTimeSelectExpression } from '#lib/server/reading-time.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';

const DEFAULT_FEED_PAGE_LIMIT = 25;

export type FeedArticleRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url?: string | null;
  comments_url?: string | null;
  title: string;
  author: string | null;
  summary: string | null;
  image_url: string | null;
  categories: string | null;
  published_at: number | null;
  fetched_at: number | null;
  read: number;
  saved: number;
  hidden: number;
  thumbs_up: number;
  boosted?: number;
  thumbs_down: number;
  rejected?: number;
  hide_reason?: 'preference_model' | null;
  matched_features?: AutoHideAttributionFeature[];
  heuristic_score: number | null;
  combined_score: number | null;
  reading_time_minutes?: number | null;
  feed_title: string | null;
  feed_url: string | null;
  feed_open_mode: string | null;
  feed_category?: string | null;
  feed_audio_playback_rate?: number | null;
  feed_audio_skip_intro_secs?: number | null;
  feed_audio_skip_outro_secs?: number | null;
};

export type FeedArticlesQueryResult = {
  articles: FeedArticleRow[];
  page: number;
  totalPages: number;
  totalArticles: number;
  hiddenContentLimit: number | null;
  hasMore: boolean;
  nextCursor: string | null;
  snapshotAt: number;
  snapshotRevision: number;
};

type FeedArticlesQueryOptions = {
  feedId: string;
  page?: number;
  limit?: number;
  offset?: number;
  showHiddenContent?: boolean;
  unreadOnly?: boolean;
  sort?: ArticleSort;
  snapshotAt?: number;
  afterSnapshotAt?: number;
  snapshotRevision?: number;
  cursor?: string | ArticleCursor;
  excludeIds?: readonly string[];
};

export function buildAutoHiddenWhereClause(alias: string): string {
  return `
    ${alias}.hidden = 1
    AND ${alias}.cleared_at IS NULL
    AND COALESCE(${alias}.rejected, 0) = 0
    AND COALESCE(${alias}.thumbs_down, 0) = 0
    AND EXISTS (
      SELECT 1
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type = 'hide'
        AND json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.auto') = 1
        AND json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') = 'preference_model'
        AND COALESCE(json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
    )
    AND NOT EXISTS (
      SELECT 1
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type = 'hide'
        AND COALESCE(json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
        AND (
          json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.auto') IS NULL
          OR json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') IS NULL
          OR json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') != 'preference_model'
        )
    )
  `;
}

const FEED_ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url,
  a.enclosure_url, a.enclosure_kind, a.enclosure_duration_seconds, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.boosted, a.thumbs_down, a.rejected,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.url as feed_url, f.open_mode as feed_open_mode, f.category as feed_category,
  f.audio_playback_rate as feed_audio_playback_rate,
  f.audio_skip_intro_secs as feed_audio_skip_intro_secs,
  f.audio_skip_outro_secs as feed_audio_skip_outro_secs
`;

function feedArticleColumnsSql(db: ReturnType<typeof getDb>): string {
  return `${FEED_ARTICLE_COLUMNS}, ${readingTimeSelectExpression(db, 'a')}`;
}

export function buildAutoHiddenFeedQuery(
  selectColumns: string,
  options: { includeArticleId?: boolean; limit?: boolean } = {},
): string {
  const autoHiddenPredicate = options.includeArticleId
    ? `((${buildAutoHiddenWhereClause('a')}) OR a.id = ?)`
    : buildAutoHiddenWhereClause('a');
  return `
    SELECT ${selectColumns}
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.feed_id = ?
      AND ${autoHiddenPredicate}
    ORDER BY ${effectiveTimestampExpression('a')} DESC, a.fetched_at DESC
    ${options.limit ? 'LIMIT ?' : ''}
  `;
}

export function getFeedArticles(
  options: FeedArticlesQueryOptions,
): FeedArticlesQueryResult {
  const db = getDb();
  const page = Math.max(1, Math.floor(options.page || 1));

  if (options.showHiddenContent) {
    const limit = Math.min(
      200,
      Math.max(1, Math.floor(options.limit || DEFAULT_FEED_PAGE_LIMIT)),
    );
    const offset = Math.max(
      0,
      Math.floor(options.offset ?? (page - 1) * limit),
    );
    const sort = parseArticleSort(options.sort);
    const decodedCursor =
      typeof options.cursor === 'string'
        ? decodeArticleCursor(options.cursor, sort, 'hidden')
        : options.cursor;
    if (decodedCursor && decodedCursor.sort !== sort) {
      throw new ArticleCursorError('Cursor sort does not match requested sort');
    }
    if (
      decodedCursor &&
      decodedCursor.scope !== undefined &&
      decodedCursor.scope !== 'hidden'
    ) {
      throw new ArticleCursorError(
        'Cursor scope does not match requested stream',
      );
    }
    if (
      decodedCursor &&
      typeof options.snapshotAt === 'number' &&
      Number.isSafeInteger(options.snapshotAt) &&
      options.snapshotAt !== decodedCursor.snapshotAt
    ) {
      throw new ArticleCursorError(
        'Cursor snapshot does not match requested snapshotAt',
      );
    }
    if (
      decodedCursor &&
      options.snapshotRevision !== undefined &&
      options.snapshotRevision !== decodedCursor.revision
    ) {
      throw new ArticleCursorError(
        'Cursor revision does not match requested snapshotRevision',
      );
    }

    const explicitSnapshotAt =
      decodedCursor?.snapshotAt ??
      (typeof options.snapshotAt === 'number' &&
      Number.isSafeInteger(options.snapshotAt) &&
      options.snapshotAt >= 0
        ? options.snapshotAt
        : undefined);
    const cursorSnapshotAt = explicitSnapshotAt ?? Date.now();
    const snapshotRevision =
      decodedCursor?.revision ??
      (typeof options.snapshotRevision === 'number' &&
      Number.isSafeInteger(options.snapshotRevision) &&
      options.snapshotRevision >= 0
        ? options.snapshotRevision
        : getServerStateRevision(db));

    const hiddenWhere = [
      'a.feed_id = ?',
      '(a.snoozed_until IS NULL OR a.snoozed_until <= ?)',
      buildAutoHiddenWhereClause('a'),
    ];
    const hiddenParams: Array<string | number> = [
      options.feedId,
      cursorSnapshotAt,
    ];
    if (options.unreadOnly) {
      hiddenWhere.push('a.read = 0');
    }
    if (explicitSnapshotAt !== undefined) {
      hiddenWhere.push('a.fetched_at <= ?');
      hiddenParams.push(explicitSnapshotAt);
    }

    const countResult = db
      .prepare(
        `
        SELECT COUNT(*) as count
        FROM articles a
        WHERE ${hiddenWhere.join(' AND ')}
      `,
      )
      .get(...hiddenParams) as { count: number };

    const effectiveOffset = decodedCursor ? 0 : offset;
    let rawRows: Array<
      FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
    >;

    if (sort === 'newest' || sort === 'oldest') {
      const dir = sort === 'oldest' ? 'ASC' : 'DESC';
      const tsExpr = effectiveTimestampExpression('a');
      const chronoWhere = [...hiddenWhere];
      const chronoParams = [...hiddenParams];

      if (decodedCursor) {
        const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
          idExpr: 'a.id',
          timestampExpr: tsExpr,
        });
        chronoWhere.push(cursorClause.sql);
        chronoParams.push(...cursorClause.params);
      } else {
        const excludeIds = Array.from(
          new Set((options.excludeIds || []).filter(Boolean)),
        ).slice(0, 200);
        if (excludeIds.length > 0) {
          chronoWhere.push(
            `a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`,
          );
          chronoParams.push(...excludeIds);
        }
      }

      rawRows = db
        .prepare(
          `
          WITH page AS (
            SELECT a.id,
                   ${tsExpr} AS effective_ts,
                   0.0 AS effective_score
            FROM articles a
            WHERE ${chronoWhere.join(' AND ')}
            ORDER BY ${chronologicalOrderByClause(sort, 'a')}
            LIMIT ? OFFSET ?
          )
          SELECT ${feedArticleColumnsSql(db)},
                 'preference_model' as hide_reason,
                 p.effective_score AS _cursor_score,
                 p.effective_ts AS _cursor_ts
          FROM page p
          JOIN articles a ON a.id = p.id
          JOIN feeds f ON f.id = a.feed_id
          ORDER BY p.effective_ts ${dir}, p.id ${dir}
        `,
        )
        .all(...chronoParams, limit + 1, effectiveOffset) as Array<
        FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
      >;
    } else {
      const postWhere: string[] = ['1 = 1'];
      const postParams: Array<string | number> = [];

      if (decodedCursor) {
        const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
          idExpr: 's.id',
          timestampExpr: 's.effective_ts',
          scoreExpr: 's.effective_score',
        });
        postWhere.push(cursorClause.sql);
        postParams.push(...cursorClause.params);
      } else {
        const excludeIds = Array.from(
          new Set((options.excludeIds || []).filter(Boolean)),
        ).slice(0, 200);
        if (excludeIds.length > 0) {
          postWhere.push(
            `s.id NOT IN (${excludeIds.map(() => '?').join(', ')})`,
          );
          postParams.push(...excludeIds);
        }
      }

      const scoreExpr = rankingOrderExpression('a', cursorSnapshotAt);
      rawRows = db
        .prepare(
          `
          WITH scored AS (
            SELECT a.id,
                   ${effectiveTimestampExpression('a')} AS effective_ts,
                   ${scoreExpr} AS effective_score
            FROM articles a
            WHERE ${hiddenWhere.join(' AND ')}
          ),
          page AS (
            SELECT s.id, s.effective_ts, s.effective_score
            FROM scored s
            WHERE ${postWhere.join(' AND ')}
            ORDER BY effective_score DESC, effective_ts DESC, id DESC
            LIMIT ? OFFSET ?
          )
          SELECT ${feedArticleColumnsSql(db)},
                 'preference_model' as hide_reason,
                 p.effective_score AS _cursor_score,
                 p.effective_ts AS _cursor_ts
          FROM page p
          JOIN articles a ON a.id = p.id
          JOIN feeds f ON f.id = a.feed_id
          ORDER BY p.effective_score DESC, p.effective_ts DESC, p.id DESC
        `,
        )
        .all(
          ...hiddenParams,
          ...postParams,
          limit + 1,
          effectiveOffset,
        ) as Array<
        FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
      >;
    }

    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const last = pageRows.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeArticleCursor({
            sort,
            snapshotAt: cursorSnapshotAt,
            scope: 'hidden',
            revision: snapshotRevision,
            ...(sort === 'ranked'
              ? { score: Number(last._cursor_score ?? 0) }
              : {}),
            timestamp: Number(last._cursor_ts ?? 0),
            id: last.id,
          })
        : null;

    const attributionByArticleId = resolveAutoHideAttributionForArticles(
      db,
      pageRows.map((row) => row.id),
    );
    const articles: FeedArticleRow[] = pageRows.map(
      ({ _cursor_score, _cursor_ts, ...row }) => {
        void _cursor_score;
        void _cursor_ts;
        const matched = attributionByArticleId.get(row.id);
        return matched && matched.length > 0
          ? { ...row, matched_features: matched }
          : row;
      },
    );

    return {
      articles,
      page,
      totalPages: Math.ceil(countResult.count / limit),
      totalArticles: countResult.count,
      hiddenContentLimit: null,
      hasMore,
      nextCursor,
      snapshotAt: cursorSnapshotAt,
      snapshotRevision,
    };
  }

  const limit = Math.min(
    200,
    Math.max(1, Math.floor(options.limit || DEFAULT_FEED_PAGE_LIMIT)),
  );
  const offset = Math.max(0, Math.floor(options.offset ?? (page - 1) * limit));
  const sort = parseArticleSort(options.sort);
  const decodedCursor =
    typeof options.cursor === 'string'
      ? decodeArticleCursor(options.cursor, sort, 'live')
      : options.cursor;
  if (decodedCursor && decodedCursor.sort !== sort) {
    throw new ArticleCursorError('Cursor sort does not match requested sort');
  }
  if (
    decodedCursor &&
    decodedCursor.scope !== undefined &&
    decodedCursor.scope !== 'live'
  ) {
    throw new ArticleCursorError(
      'Cursor scope does not match requested stream',
    );
  }
  if (
    decodedCursor &&
    typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt !== decodedCursor.snapshotAt
  ) {
    throw new ArticleCursorError(
      'Cursor snapshot does not match requested snapshotAt',
    );
  }
  if (
    decodedCursor &&
    options.snapshotRevision !== undefined &&
    options.snapshotRevision !== decodedCursor.revision
  ) {
    throw new ArticleCursorError(
      'Cursor revision does not match requested snapshotRevision',
    );
  }

  const explicitAfterSnapshotAt =
    typeof options.afterSnapshotAt === 'number' &&
    Number.isSafeInteger(options.afterSnapshotAt) &&
    options.afterSnapshotAt >= 0
      ? options.afterSnapshotAt
      : undefined;
  if (decodedCursor && explicitAfterSnapshotAt !== undefined) {
    throw new ArticleCursorError('Cannot combine cursor with afterSnapshotAt');
  }

  const explicitSnapshotAt =
    decodedCursor?.snapshotAt ??
    (typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt >= 0
      ? options.snapshotAt
      : undefined);
  const initialSnapshot = decodedCursor
    ? null
    : captureStateSnapshot(db, explicitSnapshotAt);
  const cursorSnapshotAt =
    decodedCursor?.snapshotAt ?? initialSnapshot!.snapshotAt;
  const snapshotRevision =
    decodedCursor?.revision ??
    (typeof options.snapshotRevision === 'number' &&
    Number.isSafeInteger(options.snapshotRevision) &&
    options.snapshotRevision >= 0
      ? options.snapshotRevision
      : initialSnapshot!.revision);
  const snapshotAshId =
    decodedCursor?.ashId ?? initialSnapshot?.historyWatermark;
  const snapshotUiId =
    decodedCursor?.uiId ?? initialSnapshot?.interactionWatermark;
  const snapshotShId = decodedCursor?.shId ?? initialSnapshot?.scoreWatermark;

  const filterWhere = [
    'a.hidden = 0',
    'a.thumbs_down = 0',
    'COALESCE(a.rejected, 0) = 0',
    'a.cleared_at IS NULL',
    '(a.snoozed_until IS NULL OR a.snoozed_until <= ?)',
    'a.feed_id = ?',
  ];
  const filterParams: Array<string | number> = [
    cursorSnapshotAt,
    options.feedId,
  ];
  if (options.unreadOnly) {
    filterWhere.push('a.read = 0');
  }
  if (explicitAfterSnapshotAt !== undefined) {
    filterWhere.push('a.fetched_at > ?');
    filterParams.push(explicitAfterSnapshotAt);
  } else if (explicitSnapshotAt !== undefined) {
    filterWhere.push('a.fetched_at <= ?');
    filterParams.push(explicitSnapshotAt);
  }

  // Valid wherever filterWhere's `a.hidden = 0` applies. Without statistics SQLite
  // otherwise walks every row of the feed through a non-partial feed_id index.
  const visibleIndex = 'INDEXED BY idx_articles_feed_visible_order';

  const countResult = db
    .prepare(
      `SELECT COUNT(*) as count FROM articles a ${visibleIndex} WHERE ${filterWhere.join(' AND ')}`,
    )
    .get(...filterParams) as { count: number };

  const effectiveOffset = decodedCursor ? 0 : offset;
  let rawRows: Array<
    FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
  >;

  if (sort === 'newest' || sort === 'oldest') {
    const dir = sort === 'oldest' ? 'ASC' : 'DESC';
    const tsExpr = effectiveTimestampExpression('a');
    const chronoWhere = [...filterWhere];
    const chronoParams = [...filterParams];

    if (decodedCursor) {
      const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
        idExpr: 'a.id',
        timestampExpr: tsExpr,
      });
      chronoWhere.push(cursorClause.sql);
      chronoParams.push(...cursorClause.params);
    } else {
      const excludeIds = Array.from(
        new Set((options.excludeIds || []).filter(Boolean)),
      ).slice(0, 200);
      if (excludeIds.length > 0) {
        chronoWhere.push(
          `a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`,
        );
        chronoParams.push(...excludeIds);
      }
    }

    rawRows = db
      .prepare(
        `
        WITH page AS (
          SELECT a.id,
                 ${tsExpr} AS effective_ts,
                 0.0 AS effective_score
          FROM articles a ${visibleIndex}
          WHERE ${chronoWhere.join(' AND ')}
          ORDER BY ${chronologicalOrderByClause(sort, 'a')}
          LIMIT ? OFFSET ?
        )
        SELECT ${feedArticleColumnsSql(db)},
               p.effective_score AS _cursor_score,
               p.effective_ts AS _cursor_ts
        FROM page p
        JOIN articles a ON a.id = p.id
        JOIN feeds f ON f.id = a.feed_id
        ORDER BY p.effective_ts ${dir}, p.id ${dir}
      `,
      )
      .all(...chronoParams, limit + 1, effectiveOffset) as Array<
      FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
    >;
  } else {
    const useSnapshotRetention = Boolean(
      decodedCursor || offset > 0 || (options.excludeIds?.length ?? 0) > 0,
    );
    const rankedPreWhere: string[] = [];
    const rankedPreParams: Array<string | number> = [];

    if (useSnapshotRetention) {
      const currentServerRevision = getServerStateRevision(db);
      const watermarks: SnapshotWatermarks | undefined =
        typeof snapshotAshId === 'number' &&
        Number.isSafeInteger(snapshotAshId) &&
        snapshotAshId >= 0 &&
        typeof snapshotUiId === 'number' &&
        Number.isSafeInteger(snapshotUiId) &&
        snapshotUiId >= 0
          ? {
              ashId: snapshotAshId,
              uiId: snapshotUiId,
              revisionChanged:
                decodedCursor?.revision !== undefined
                  ? currentServerRevision !== decodedCursor.revision
                  : false,
            }
          : undefined;
      const snapshotVisible = buildSnapshotVisibleClause(
        'a',
        cursorSnapshotAt,
        watermarks,
      );
      rankedPreWhere.push(snapshotVisible.sql);
      rankedPreParams.push(...snapshotVisible.params);
      if (options.unreadOnly) {
        const snapshotUnread = buildSnapshotUnreadClause(
          'a',
          cursorSnapshotAt,
          watermarks,
        );
        rankedPreWhere.push(snapshotUnread.sql);
        rankedPreParams.push(...snapshotUnread.params);
      }
      rankedPreWhere.push('a.feed_id = ?', 'a.cleared_at IS NULL');
      rankedPreParams.push(options.feedId);
      const snapshotSnooze = buildSnapshotSnoozeClause(
        'a',
        cursorSnapshotAt,
        watermarks,
      );
      if (watermarks?.revisionChanged) {
        rankedPreWhere.push(
          '(a.snoozed_until IS NULL OR a.snoozed_until <= ?)',
        );
        rankedPreParams.push(Date.now());
      }
      rankedPreWhere.push(snapshotSnooze.sql, 'a.fetched_at <= ?');
      rankedPreParams.push(...snapshotSnooze.params, cursorSnapshotAt);
      if (explicitAfterSnapshotAt !== undefined) {
        rankedPreWhere.push('a.fetched_at > ?');
        rankedPreParams.push(explicitAfterSnapshotAt);
      }
    } else {
      rankedPreWhere.push(...filterWhere);
      rankedPreParams.push(...filterParams);
      if (explicitSnapshotAt === undefined) {
        rankedPreWhere.push('a.fetched_at <= ?');
        rankedPreParams.push(cursorSnapshotAt);
      }
    }

    const postWhere: string[] = useSnapshotRetention
      ? [
          's.hidden = 0',
          's.thumbs_down = 0',
          's.rejected = 0',
          ...(options.unreadOnly ? ['s.read = 0'] : []),
        ]
      : ['1 = 1'];
    const postParams: Array<string | number> = [];

    if (decodedCursor) {
      const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
        idExpr: 's.id',
        timestampExpr: 's.effective_ts',
        scoreExpr: 's.effective_score',
      });
      postWhere.push(cursorClause.sql);
      postParams.push(...cursorClause.params);
    } else {
      const excludeIds = Array.from(
        new Set((options.excludeIds || []).filter(Boolean)),
      ).slice(0, 200);
      if (excludeIds.length > 0) {
        postWhere.push(`s.id NOT IN (${excludeIds.map(() => '?').join(', ')})`);
        postParams.push(...excludeIds);
      }
    }

    const reconstructScoreWatermark =
      useSnapshotRetention &&
      typeof snapshotShId === 'number' &&
      Number.isSafeInteger(snapshotShId) &&
      snapshotShId >= 0 &&
      getScoreHistoryWatermark(db) > snapshotShId
        ? snapshotShId
        : undefined;
    const scoreExpr = rankingOrderExpression(
      'a',
      explicitAfterSnapshotAt !== undefined ? Date.now() : cursorSnapshotAt,
      reconstructScoreWatermark,
    );
    rawRows = db
      .prepare(
        `
        WITH scored AS (
          SELECT a.id,
                 a.read,
                 a.hidden,
                 COALESCE(a.rejected, 0) AS rejected,
                 a.thumbs_down,
                 ${effectiveTimestampExpression('a')} AS effective_ts,
                 ${scoreExpr} AS effective_score
          FROM articles a ${useSnapshotRetention ? '' : visibleIndex}
          WHERE ${rankedPreWhere.join(' AND ')}
        ),
        page AS (
          SELECT s.id, s.effective_ts, s.effective_score
          FROM scored s
          WHERE ${postWhere.join(' AND ')}
          ORDER BY effective_score DESC, effective_ts DESC, id DESC
          LIMIT ? OFFSET ?
        )
        SELECT ${feedArticleColumnsSql(db)},
               p.effective_score AS _cursor_score,
               p.effective_ts AS _cursor_ts
        FROM page p
        JOIN articles a ON a.id = p.id
        JOIN feeds f ON f.id = a.feed_id
        ORDER BY p.effective_score DESC, p.effective_ts DESC, p.id DESC
      `,
      )
      .all(
        ...rankedPreParams,
        ...postParams,
        limit + 1,
        effectiveOffset,
      ) as Array<
      FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
    >;
  }

  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeArticleCursor({
          sort,
          snapshotAt: cursorSnapshotAt,
          scope: 'live',
          revision: snapshotRevision,
          ...(typeof snapshotAshId === 'number'
            ? { ashId: snapshotAshId }
            : {}),
          ...(typeof snapshotUiId === 'number' ? { uiId: snapshotUiId } : {}),
          ...(sort === 'ranked' && typeof snapshotShId === 'number'
            ? { shId: snapshotShId }
            : {}),
          ...(sort === 'ranked'
            ? { score: Number(last._cursor_score ?? 0) }
            : {}),
          timestamp: Number(last._cursor_ts ?? 0),
          id: last.id,
        })
      : null;

  const articles: FeedArticleRow[] = pageRows.map(
    ({ _cursor_score, _cursor_ts, ...row }) => {
      void _cursor_score;
      void _cursor_ts;
      return row;
    },
  );

  return {
    articles,
    page,
    totalPages: Math.ceil(countResult.count / limit),
    totalArticles: countResult.count,
    hiddenContentLimit: null,
    hasMore,
    nextCursor,
    snapshotAt: cursorSnapshotAt,
    snapshotRevision,
  };
}
