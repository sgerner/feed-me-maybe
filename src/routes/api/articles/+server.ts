import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { normalizeArticleTagKey } from '#lib/article-tags.ts';
import { normalizeCategory } from '#lib/category.ts';
import {
  parseHistorySort,
  parseStrictHistorySort,
} from '#lib/history-filters.ts';
import { hasReadApiAuth } from '#lib/server/auth/tokens.ts';
import { attachUserTagsToArticles } from '#lib/server/article-tags.ts';
import { buildOptionalHideReasonExpression } from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import {
  buildPureHideOnOpenWhereClause,
  listHistoryArticles,
} from '#lib/server/history.ts';
import {
  ArticleCursorError,
  buildArticleCursorWhereClause,
  buildGlobalStreamFilter,
  decodeArticleCursor,
  encodeArticleCursor,
  parseArticleSort,
  parseSavedArticleSort,
  parseStrictArticleSort,
  parseStrictSavedArticleSort,
  queryGlobalArticlePage,
  queryGlobalArticleRankingByIds,
  rankingScoreExpression,
  savedOrderByClause,
  savedTimestampExpression,
  type ArticleCursor,
  type ArticleCursorScope,
  type ArticleSort,
} from '#lib/server/ranking.ts';
import { readingTimeSelectExpression } from '#lib/server/reading-time.ts';
import {
  captureStateSnapshot,
  getScoreHistoryWatermark,
  getServerStateRevision,
} from '#lib/server/state-revision.ts';

type SavedCursorRow = Record<string, unknown> & {
  id: string;
  _cursor_score?: number;
  _cursor_ts: number;
};

const SAFE_UI_META_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
const SAFE_PRIOR_UI_META_SQL =
  "CASE WHEN json_valid(prior_ui.metadata) THEN prior_ui.metadata ELSE '{}' END";
const MAX_STATE_SYNC_IDS = 1000;
const STATE_SYNC_CHUNK_SIZE = 400;

function queryArticleStatesByIds(
  db: ReturnType<typeof getDb>,
  ids: readonly string[],
): Array<Record<string, unknown>> {
  if (ids.length === 0) return [];
  const hideReasonExpr = buildOptionalHideReasonExpression('a');
  const hideOnOpenExpr = buildPureHideOnOpenWhereClause('a');
  const results: Array<Record<string, unknown>> = [];
  for (let index = 0; index < ids.length; index += STATE_SYNC_CHUNK_SIZE) {
    const chunk = ids.slice(index, index + STATE_SYNC_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `
        SELECT a.id,
               a.read,
               a.read_at,
               a.saved,
               CASE
                 WHEN a.hidden = 1 THEN 1
                 WHEN a.cleared_at IS NOT NULL AND COALESCE(a.saved, 0) = 0 THEN 1
                 ELSE 0
               END AS hidden,
               CASE WHEN ${hideOnOpenExpr} THEN 1 ELSE 0 END AS hide_on_open,
               CASE
                 WHEN a.hidden = 1 THEN (${hideReasonExpr})
                 WHEN a.cleared_at IS NOT NULL AND COALESCE(a.saved, 0) = 0 THEN 'cleared'
                 ELSE NULL
               END AS hide_reason,
               a.thumbs_up,
               a.boosted,
               a.thumbs_down,
               COALESCE(a.rejected, 0) AS rejected,
               a.fetched_at
        FROM articles a
        WHERE a.id IN (${placeholders})
      `,
      )
      .all(...chunk) as Array<Record<string, unknown>>;
    results.push(...rows);
  }
  return results;
}

function buildPostWatermarkSaveExclusionClause(
  alias: string,
  ashId: number,
  uiId: number,
): { sql: string; params: [number, number, number, number] } {
  return {
    sql: `NOT (
      COALESCE((
        SELECT json_extract(ash.before_state, '$.saved')
        FROM article_state_history ash
        WHERE ash.article_id = ${alias}.id
          AND ash.rowid > ?
          AND ash.undone_at IS NULL
          AND json_valid(ash.before_state) = 1
        ORDER BY ash.rowid ASC
        LIMIT 1
      ), -1) = 0
      OR (
        NOT EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ${alias}.id
            AND ash.rowid > ?
            AND ash.undone_at IS NULL
        )
        AND EXISTS (
          SELECT 1
          FROM user_interactions ui
          WHERE ui.article_id = ${alias}.id
            AND ui.rowid > ?
            AND ui.interaction_type = 'save'
            AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
        )
        AND NOT EXISTS (
          SELECT 1
          FROM user_interactions prior_ui
          WHERE prior_ui.article_id = ${alias}.id
            AND prior_ui.rowid <= ?
            AND prior_ui.interaction_type IN ('save', 'unsave')
            AND COALESCE(json_extract(${SAFE_PRIOR_UI_META_SQL}, '$.undone_at'), 0) = 0
        )
      )
    )`,
    params: [ashId, ashId, uiId, uiId],
  };
}

export const GET: RequestHandler = async ({ locals, url }) => {
  if (!hasReadApiAuth(locals)) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const feedId = url.searchParams.get('feedId');
  const showHiddenContent = url.searchParams.get('showHidden') === '1';
  const unreadOnly = url.searchParams.get('unread') === '1';
  const inProgressOnly = url.searchParams.get('inProgress') === '1';
  const savedOnly = url.searchParams.get('saved') === '1';
  const historyOnly = url.searchParams.get('history') === '1';
  const tagKey = normalizeArticleTagKey(url.searchParams.get('tag') ?? '');
  if (savedOnly && historyOnly) {
    return Response.json(
      { error: 'Cannot combine saved and history stream scopes' },
      { status: 400 },
    );
  }
  const rawSort = url.searchParams.get('sort');
  const rawCursor = url.searchParams.get('cursor');
  const requestedIds = url.searchParams.getAll('id');
  const isArticleIdRequest = requestedIds.length > 0;
  const rawLimit = url.searchParams.get('limit');
  const parsedLimit =
    rawLimit !== null && /^\d{1,4}$/.test(rawLimit) ? Number(rawLimit) : 25;
  const limit = Math.min(200, Math.max(1, parsedLimit || 25));
  const rawOffset = url.searchParams.get('offset');
  const offset =
    rawOffset !== null && /^\d{1,8}$/.test(rawOffset)
      ? Number(rawOffset)
      : (page - 1) * limit;

  const rawExcludeIds = [
    ...url.searchParams.getAll('excludeIds'),
    ...url.searchParams.getAll('excludeId'),
  ];
  const excludeIds = Array.from(
    new Set(
      rawExcludeIds
        .flatMap((value) => value.split(','))
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= 128),
    ),
  ).slice(0, 200);
  const effectiveOffset =
    excludeIds.length > 0 ? Math.max(0, offset - excludeIds.length) : offset;

  const rawSnapshotAt = url.searchParams.get('snapshotAt');
  const parsedSnapshotAt =
    rawSnapshotAt !== null && rawSnapshotAt !== ''
      ? /^\d{1,13}$/.test(rawSnapshotAt)
        ? Number(rawSnapshotAt)
        : NaN
      : undefined;
  const snapshotAt =
    parsedSnapshotAt !== undefined && Number.isSafeInteger(parsedSnapshotAt)
      ? parsedSnapshotAt
      : undefined;

  const rawSnapshotRevision = url.searchParams.get('snapshotRevision');
  if (
    rawSnapshotRevision !== null &&
    rawSnapshotRevision !== '' &&
    !/^\d{1,12}$/.test(rawSnapshotRevision)
  ) {
    return Response.json(
      { error: 'Invalid snapshotRevision' },
      { status: 400 },
    );
  }
  const parsedSnapshotRevision =
    rawSnapshotRevision !== null && rawSnapshotRevision !== ''
      ? Number(rawSnapshotRevision)
      : undefined;
  const snapshotRevision =
    parsedSnapshotRevision !== undefined &&
    Number.isSafeInteger(parsedSnapshotRevision) &&
    parsedSnapshotRevision >= 0
      ? parsedSnapshotRevision
      : undefined;

  const rawAfterSnapshotAt = url.searchParams.get('afterSnapshotAt');
  if (
    rawAfterSnapshotAt !== null &&
    rawAfterSnapshotAt !== '' &&
    !/^\d{1,13}$/.test(rawAfterSnapshotAt)
  ) {
    return Response.json({ error: 'Invalid afterSnapshotAt' }, { status: 400 });
  }
  const parsedAfterSnapshotAt =
    rawAfterSnapshotAt !== null && rawAfterSnapshotAt !== ''
      ? Number(rawAfterSnapshotAt)
      : undefined;
  const afterSnapshotAt =
    parsedAfterSnapshotAt !== undefined &&
    Number.isSafeInteger(parsedAfterSnapshotAt) &&
    parsedAfterSnapshotAt >= 0
      ? parsedAfterSnapshotAt
      : undefined;
  if (rawCursor !== null && afterSnapshotAt !== undefined) {
    return Response.json(
      { error: 'Cannot combine cursor with afterSnapshotAt' },
      { status: 400 },
    );
  }

  const rawStateIds = [
    ...url.searchParams.getAll('stateIds'),
    ...url.searchParams.getAll('stateId'),
  ];
  const stateIds = Array.from(
    new Set(
      rawStateIds
        .flatMap((value) => value.split(','))
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= 128),
    ),
  ).slice(0, MAX_STATE_SYNC_IDS);
  const stateOnly = url.searchParams.get('stateOnly') === '1';
  const articleStates =
    stateIds.length > 0 ? queryArticleStatesByIds(db, stateIds) : undefined;
  const statePayload = articleStates !== undefined ? { articleStates } : {};

  if (stateOnly && !isArticleIdRequest && afterSnapshotAt === undefined) {
    return Response.json({
      articles: [],
      nextCursor: null,
      ...statePayload,
    });
  }

  const expectedScope: ArticleCursorScope = savedOnly
    ? 'saved'
    : historyOnly
      ? 'history'
      : showHiddenContent && feedId
        ? 'hidden'
        : 'live';

  let sort: ArticleSort;
  let decodedCursor: ArticleCursor | undefined;
  if (rawCursor !== null) {
    try {
      if (historyOnly) {
        sort = parseStrictHistorySort(rawSort);
      } else if (savedOnly) {
        sort = parseStrictSavedArticleSort(rawSort);
      } else {
        sort = parseStrictArticleSort(rawSort);
      }
      decodedCursor = decodeArticleCursor(rawCursor, sort, expectedScope);
      if (
        rawSnapshotAt !== null &&
        rawSnapshotAt !== '' &&
        snapshotAt !== decodedCursor.snapshotAt
      ) {
        throw new ArticleCursorError(
          'Cursor snapshot does not match requested snapshotAt',
        );
      }
      if (
        snapshotRevision !== undefined &&
        snapshotRevision !== decodedCursor.revision
      ) {
        throw new ArticleCursorError(
          'Cursor revision does not match requested snapshotRevision',
        );
      }
    } catch (err: unknown) {
      return Response.json(
        {
          error:
            err instanceof ArticleCursorError
              ? err.message
              : 'Invalid article cursor',
        },
        { status: 400 },
      );
    }
  } else {
    sort = historyOnly
      ? parseHistorySort(rawSort)
      : savedOnly
        ? parseSavedArticleSort(rawSort)
        : parseArticleSort(rawSort);
  }

  if (savedOnly) {
    const savedWhereParts = ['a.saved = 1'];
    if (unreadOnly) {
      savedWhereParts.push('+a.read = 0');
    }
    if (inProgressOnly) {
      savedWhereParts.push(
        'a.reading_progress_ratio >= 0.05 AND a.reading_progress_ratio < 0.95',
      );
    }
    const savedParams: unknown[] = [];
    if (tagKey) {
      savedWhereParts.push(
        'EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)',
      );
      savedParams.push(tagKey);
    }
    let savedWhere = savedWhereParts.join(' AND ');
    const hideReasonExpr = buildOptionalHideReasonExpression('a');
    const readingTimeExpr = readingTimeSelectExpression(db, 'a');
    const stateChangedExpr = `CASE WHEN COALESCE(a.hidden, 0) = 1 OR COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1 THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) ELSE NULL END`;
    const savedSelectColumns = `
      a.id, a.feed_id, a.title, a.author, a.categories, a.url,
      a.external_url, a.comments_url,
      a.summary, a.image_url, a.enclosure_url, a.enclosure_kind, a.enclosure_duration_seconds,
      a.published_at, a.fetched_at, a.updated_at,
      a.saved, a.read, a.read_at, a.hidden, a.rejected, a.thumbs_up, a.boosted, a.thumbs_down,
      a.cleared_at, a.heuristic_score, a.combined_score,
      ${readingTimeExpr},
      a.reading_progress_ratio, a.reading_checkpoint_heading_id,
      a.reading_checkpoint_heading_text, a.reading_checkpoint_updated_at,
      (${hideReasonExpr}) as hide_reason,
      (${stateChangedExpr}) as state_changed_at,
      CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
      f.title as feed_title, f.url as feed_url,
      f.site_url as feed_site_url, f.category as feed_category,
      f.open_mode as feed_open_mode, f.enabled as feed_enabled,
      f.audio_playback_rate as feed_audio_playback_rate,
      f.audio_skip_intro_secs as feed_audio_skip_intro_secs,
      f.audio_skip_outro_secs as feed_audio_skip_outro_secs
    `;

    if (feedId) {
      savedWhere += ' AND a.feed_id = ?';
      savedParams.push(feedId);
    }

    if (isArticleIdRequest) {
      const articleIds = Array.from(
        new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
      ).slice(0, 100);
      if (articleIds.length === 0) {
        return Response.json({
          articles: [],
          nextCursor: null,
          ...statePayload,
        });
      }
      const placeholders = articleIds.map(() => '?').join(', ');
      const articles = attachUserTagsToArticles(
        db
          .prepare(
            `
          SELECT ${savedSelectColumns}
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE ${savedWhere} AND a.id IN (${placeholders})
          ORDER BY ${savedOrderByClause('a', sort, snapshotAt)}
        `,
          )
          .all(...savedParams, ...articleIds) as Array<{
          id: string;
          user_tags?: string[];
        }>,
        db,
      );
      return Response.json({ articles, nextCursor: null, ...statePayload });
    }

    const currentServerRevision = getServerStateRevision(db);
    const initialSnapshot = decodedCursor
      ? null
      : captureStateSnapshot(db, snapshotAt);
    const savedSnapshotAt = decodedCursor?.snapshotAt ?? snapshotAt;
    const cursorSnapshotAt = savedSnapshotAt ?? initialSnapshot!.snapshotAt;
    if (!decodedCursor && afterSnapshotAt !== undefined) {
      savedWhere += ` AND ${savedTimestampExpression('a')} > ?`;
      savedParams.push(afterSnapshotAt);
    } else if (
      savedSnapshotAt !== undefined &&
      (!decodedCursor || sort !== 'newest')
    ) {
      savedWhere += ` AND ${savedTimestampExpression('a')} <= ?`;
      savedParams.push(savedSnapshotAt);
    }

    const cursorShId = decodedCursor?.shId ?? initialSnapshot?.scoreWatermark;
    const scoreWatermark =
      sort === 'ranked' &&
      decodedCursor?.shId !== undefined &&
      getScoreHistoryWatermark(db) > decodedCursor.shId
        ? decodedCursor.shId
        : undefined;
    const savedScoreExpr = rankingScoreExpression(
      'a',
      cursorSnapshotAt,
      scoreWatermark,
    );
    if (decodedCursor) {
      const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
        idExpr: 'a.id',
        timestampExpr: savedTimestampExpression('a'),
        scoreExpr: savedScoreExpr,
      });
      savedWhere += ` AND ${cursorClause.sql}`;
      savedParams.push(...cursorClause.params);
      if (
        decodedCursor.ashId !== undefined &&
        decodedCursor.uiId !== undefined &&
        decodedCursor.revision !== undefined &&
        currentServerRevision !== decodedCursor.revision
      ) {
        const watermarkClause = buildPostWatermarkSaveExclusionClause(
          'a',
          decodedCursor.ashId,
          decodedCursor.uiId,
        );
        savedWhere += ` AND ${watermarkClause.sql}`;
        savedParams.push(...watermarkClause.params);
      }
    } else if (excludeIds.length > 0) {
      savedWhere += ` AND a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`;
      savedParams.push(...excludeIds);
    }

    const cursorScoreSelect =
      sort === 'ranked' ? `${savedScoreExpr} AS _cursor_score,` : '';
    const rows = db
      .prepare(
        `
        SELECT ${savedSelectColumns},
               ${cursorScoreSelect}
               ${savedTimestampExpression('a')} AS _cursor_ts
        FROM articles a
        CROSS JOIN feeds f ON f.id = a.feed_id
        WHERE ${savedWhere}
        ORDER BY ${savedOrderByClause('a', sort, cursorSnapshotAt, scoreWatermark)}
        LIMIT ? OFFSET ?
      `,
      )
      .all(
        ...savedParams,
        limit + 1,
        decodedCursor ? 0 : effectiveOffset,
      ) as SavedCursorRow[];

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows.at(-1);
    const cursorRevision =
      decodedCursor?.revision ?? snapshotRevision ?? initialSnapshot!.revision;
    const cursorAshId =
      decodedCursor?.ashId ?? initialSnapshot?.historyWatermark;
    const cursorUiId =
      decodedCursor?.uiId ?? initialSnapshot?.interactionWatermark;
    const nextCursor =
      hasMore && lastRow
        ? encodeArticleCursor({
            sort,
            snapshotAt: cursorSnapshotAt,
            scope: 'saved',
            revision: cursorRevision,
            ...(typeof cursorAshId === 'number' ? { ashId: cursorAshId } : {}),
            ...(typeof cursorUiId === 'number' ? { uiId: cursorUiId } : {}),
            ...(sort === 'ranked'
              ? { shId: cursorShId, score: Number(lastRow._cursor_score ?? 0) }
              : {}),
            timestamp: Number(lastRow._cursor_ts ?? 0),
            id: String(lastRow.id),
          })
        : null;
    const articles = attachUserTagsToArticles(
      pageRows.map(({ _cursor_score, _cursor_ts, ...article }) => {
        void _cursor_score;
        void _cursor_ts;
        return article as { id: string; user_tags?: string[] };
      }),
      db,
    );

    return Response.json({
      articles,
      nextCursor,
      snapshotAt: cursorSnapshotAt,
      snapshotRevision: cursorRevision,
      ...statePayload,
    });
  }

  if (historyOnly) {
    const historyCategory =
      normalizeCategory(url.searchParams.get('category')) || undefined;
    const rawReadAfter = url.searchParams.get('readAfter');
    if (
      rawReadAfter !== null &&
      rawReadAfter !== '' &&
      !/^\d{1,13}$/.test(rawReadAfter)
    ) {
      return Response.json({ error: 'Invalid readAfter' }, { status: 400 });
    }
    const readAfter =
      rawReadAfter !== null && rawReadAfter !== ''
        ? Number(rawReadAfter)
        : undefined;
    if (
      readAfter !== undefined &&
      (!Number.isSafeInteger(readAfter) || readAfter < 0)
    ) {
      return Response.json({ error: 'Invalid readAfter' }, { status: 400 });
    }

    const rawReadBefore = url.searchParams.get('readBefore');
    if (
      rawReadBefore !== null &&
      rawReadBefore !== '' &&
      !/^\d{1,13}$/.test(rawReadBefore)
    ) {
      return Response.json({ error: 'Invalid readBefore' }, { status: 400 });
    }
    const readBefore =
      rawReadBefore !== null && rawReadBefore !== ''
        ? Number(rawReadBefore)
        : undefined;
    if (
      readBefore !== undefined &&
      (!Number.isSafeInteger(readBefore) || readBefore < 0)
    ) {
      return Response.json({ error: 'Invalid readBefore' }, { status: 400 });
    }

    if (
      readAfter !== undefined &&
      readBefore !== undefined &&
      readAfter > readBefore
    ) {
      return Response.json(
        { error: 'readAfter cannot be greater than readBefore' },
        { status: 400 },
      );
    }

    try {
      return Response.json({
        ...listHistoryArticles({
          page,
          limit,
          offset: effectiveOffset,
          snapshotAt,
          snapshotRevision,
          cursor: decodedCursor,
          excludeIds,
          requestedIds: isArticleIdRequest ? requestedIds : undefined,
          feedId: feedId?.trim() || undefined,
          category: historyCategory,
          readAfter,
          readBefore,
          sort: sort === 'oldest' ? 'oldest' : 'newest',
        }),
        ...statePayload,
      });
    } catch (err: unknown) {
      return Response.json(
        {
          error:
            err instanceof ArticleCursorError
              ? err.message
              : 'Invalid article cursor',
        },
        { status: 400 },
      );
    }
  }

  const category = normalizeCategory(url.searchParams.get('category'));
  const cleanRequestedIds = isArticleIdRequest
    ? Array.from(
        new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
      ).slice(0, 100)
    : [];

  const readRequested = (ids: string[]) => {
    // Explicit ID requests refresh live items, including arrivals after the
    // page snapshot. Freeze the clock for snoozes and freshness only.
    const at = Date.now();
    const { whereClause, params } = buildGlobalStreamFilter({
      category,
      unreadOnly,
      feedId,
      referenceTimeMs: at,
    });
    return queryGlobalArticleRankingByIds(
      db,
      feedId ? `f.enabled = 1 AND (${whereClause})` : whereClause,
      params,
      ids,
      sort,
      !feedId,
      at,
    );
  };

  if (isArticleIdRequest && afterSnapshotAt === undefined) {
    return Response.json({
      articles: readRequested(cleanRequestedIds),
      nextCursor: null,
      ...statePayload,
    });
  }

  const mergeRequestedArticles = <T extends { id: string }>(
    baseArticles: T[],
  ): T[] => {
    if (cleanRequestedIds.length === 0) return baseArticles;
    const seen = new Set(baseArticles.map((article) => article.id));
    const missingIds = cleanRequestedIds.filter((id) => !seen.has(id));
    if (missingIds.length === 0) return baseArticles;
    const extra = readRequested(missingIds) as T[];
    return extra.length > 0 ? [...baseArticles, ...extra] : baseArticles;
  };

  if (feedId) {
    const feedPage = getFeedArticles({
      feedId,
      page,
      limit,
      offset: effectiveOffset,
      showHiddenContent,
      unreadOnly,
      sort,
      snapshotAt,
      afterSnapshotAt,
      snapshotRevision,
      cursor: decodedCursor,
      excludeIds,
    });
    return Response.json({
      articles: showHiddenContent
        ? feedPage.articles
        : mergeRequestedArticles(feedPage.articles),
      totalArticles: feedPage.totalArticles,
      nextCursor: afterSnapshotAt !== undefined ? null : feedPage.nextCursor,
      snapshotAt: feedPage.snapshotAt,
      snapshotRevision: feedPage.snapshotRevision,
      ...statePayload,
    });
  }

  const pageResult = queryGlobalArticlePage<{ id: string }>(db, {
    category: category ?? undefined,
    unreadOnly,
    feedId,
    sort,
    snapshotAt,
    afterSnapshotAt,
    snapshotRevision,
    cursor: decodedCursor,
    limit,
    offset: effectiveOffset,
    excludeIds,
  });

  return Response.json({
    articles: mergeRequestedArticles(pageResult.articles),
    nextCursor: afterSnapshotAt !== undefined ? null : pageResult.nextCursor,
    snapshotAt: pageResult.snapshotAt,
    snapshotRevision: pageResult.snapshotRevision,
    ...statePayload,
  });
};

export const HEAD: RequestHandler = async (event) => {
  const response = await GET(event);
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};
