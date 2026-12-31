import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  normalizeArticleTagKey,
  normalizeArticleTagLabel,
} from '#lib/article-tags.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';
import {
  attachUserTagsToArticles,
  listUserTags,
} from '#lib/server/article-tags.ts';
import {
  buildOptionalHideReasonExpression,
  getServerStateWatermark,
} from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { buildPureHideOnOpenWhereClause } from '#lib/server/history.ts';
import {
  encodeArticleCursor,
  parseSavedArticleSort,
  rankingScoreExpression,
  savedOrderByClause,
  savedTimestampExpression,
} from '#lib/server/ranking.ts';
import { readingTimeSelectExpression } from '#lib/server/reading-time.ts';
import {
  captureStateSnapshot,
  verifyClientStateAnchor,
} from '#lib/server/state-revision.ts';

type SavedRowWithCursor = OfflineArticle & {
  _cursor_score?: number;
  _cursor_ts: number;
};

export const load: PageServerLoad = async ({ locals, url, request }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');
  const db = getDb();
  const readingTimeExpr = readingTimeSelectExpression(db, 'a');
  const hideReasonExpr = buildOptionalHideReasonExpression('a');
  const stateChangedExpr = `CASE WHEN COALESCE(a.hidden, 0) = 1 OR COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1 THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) ELSE NULL END`;
  const page = Math.max(
    1,
    parseInt(url?.searchParams.get('page') || '1', 10) || 1,
  );
  const unreadOnly = url?.searchParams.get('unread') === '1';
  const inProgressOnly = url?.searchParams.get('inProgress') === '1';
  const rawTag = url?.searchParams.get('tag') ?? '';
  const activeTag = normalizeArticleTagLabel(rawTag);
  const activeTagKey = normalizeArticleTagKey(rawTag);
  const sort = parseSavedArticleSort(url?.searchParams.get('sort'));
  const limit = 25;
  const offset = (page - 1) * limit;
  const clientAnchor =
    url?.searchParams?.get('stateAnchor') ??
    url?.searchParams?.get('anchor') ??
    request?.headers?.get('x-offline-state-anchor');
  const snapshot = captureStateSnapshot(db, Date.now());
  const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);
  const snapshotAt = snapshot.snapshotAt;
  const snapshotRevision = snapshot.revision;
  const whereParts = ['a.saved = 1'];
  const whereParams: unknown[] = [];
  if (unreadOnly) {
    whereParts.push('+a.read = 0');
  }
  if (inProgressOnly) {
    whereParts.push(
      'a.reading_progress_ratio >= 0.05 AND a.reading_progress_ratio < 0.95',
    );
  }
  if (activeTagKey) {
    whereParts.push(
      'EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)',
    );
    whereParams.push(activeTagKey);
  }
  const whereClause = whereParts.join(' AND ');
  const cursorScoreSelect =
    sort === 'ranked'
      ? `${rankingScoreExpression('a', snapshotAt)} AS _cursor_score,`
      : '';

  const savedArticleIds =
    page === 1
      ? (
          db
            .prepare(
              `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause} ORDER BY ${savedOrderByClause('a')}`,
            )
            .all(...whereParams) as Array<{ id: string }>
        ).map((row) => String(row.id))
      : undefined;
  const totalResult =
    savedArticleIds !== undefined
      ? { count: savedArticleIds.length }
      : (db
          .prepare(
            `SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`,
          )
          .get(...whereParams) as { count: number });

  const initialRows = db
    .prepare(
      `
    SELECT a.id, a.feed_id, a.title, a.author, a.categories, a.url, a.external_url, a.comments_url, a.summary,
           a.image_url, a.enclosure_url, a.enclosure_kind, a.enclosure_duration_seconds,
           a.published_at, a.fetched_at, a.updated_at, a.saved, a.read, a.read_at,
           a.hidden, a.rejected, a.thumbs_up, a.boosted, a.thumbs_down,
           a.cleared_at, a.snoozed_until, a.heuristic_score, a.combined_score,
           ${readingTimeExpr},
           a.reading_progress_ratio, a.reading_checkpoint_heading_id,
           a.reading_checkpoint_heading_text, a.reading_checkpoint_updated_at,
           (${hideReasonExpr}) as hide_reason,
           (${stateChangedExpr}) as state_changed_at,
           CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
           ${cursorScoreSelect}
           ${savedTimestampExpression('a')} AS _cursor_ts,
           f.title as feed_title, f.url as feed_url,
           f.site_url as feed_site_url, f.category as feed_category,
           f.open_mode as feed_open_mode, f.enabled as feed_enabled,
           f.audio_playback_rate as feed_audio_playback_rate,
           f.audio_skip_intro_secs as feed_audio_skip_intro_secs,
           f.audio_skip_outro_secs as feed_audio_skip_outro_secs
    FROM articles a CROSS JOIN feeds f ON f.id = a.feed_id
    WHERE ${whereClause}
    ORDER BY ${savedOrderByClause('a', sort, snapshotAt)}
    LIMIT ? OFFSET ?
  `,
    )
    .all(...whereParams, limit + 1, offset) as SavedRowWithCursor[];

  const initialHasMore = initialRows.length > limit;
  const pageRows = initialRows.slice(0, limit);
  const lastRow = pageRows.at(-1);
  const nextCursor =
    initialHasMore && lastRow
      ? encodeArticleCursor({
          sort,
          snapshotAt,
          scope: 'saved',
          revision: snapshotRevision,
          ashId: snapshot.historyWatermark,
          uiId: snapshot.interactionWatermark,
          ...(sort === 'ranked'
            ? {
                shId: snapshot.scoreWatermark,
                score: Number(lastRow._cursor_score ?? 0),
              }
            : {}),
          timestamp: Number(lastRow._cursor_ts ?? 0),
          id: String(lastRow.id),
        })
      : null;
  const articles = attachUserTagsToArticles(
    pageRows.map(({ _cursor_score, _cursor_ts, ...article }) => {
      void _cursor_score;
      void _cursor_ts;
      return article as OfflineArticle;
    }),
    db,
  );
  const savedTags = listUserTags(db, { savedOnly: true });
  const allTags = listUserTags(db);
  const totalArticles = totalResult.count;
  const totalPages = Math.max(1, Math.ceil(totalArticles / limit));
  // Export covers the whole library, so a filtered count of zero is not enough.
  const hasSavedArticles =
    totalArticles > 0 ||
    (whereParts.length > 1 &&
      db
        .prepare(
          'SELECT 1 FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.saved = 1 LIMIT 1',
        )
        .get() !== undefined);

  return {
    articles,
    ...(savedArticleIds !== undefined ? { savedArticleIds } : {}),
    page,
    totalPages,
    totalArticles,
    hasSavedArticles,
    initialHasMore,
    nextCursor,
    unreadOnly,
    inProgressOnly,
    activeTag,
    savedTags,
    allTags,
    sort,
    snapshotAt,
    snapshotRevision,
    serverStateAt: getServerStateWatermark(),
    stateLineageId: snapshot.stateLineageId,
    stateHistoryAnchor: snapshot.historyAnchor,
    ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
  };
};
