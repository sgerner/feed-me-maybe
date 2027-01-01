import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { normalizeArticleTagKey } from '#lib/article-tags.ts';
import { hasReadApiAuth } from '#lib/server/auth/tokens.ts';
import { attachUserTagsToArticles } from '#lib/server/article-tags.ts';
import { buildOptionalHideReasonExpression } from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { buildPureHideOnOpenWhereClause } from '#lib/server/history.ts';
import { buildGlobalStreamFilter } from '#lib/server/ranking.ts';
import {
  hasArticleReadingTimeColumn,
  readingTimeSelectExpression,
} from '#lib/server/reading-time.ts';

type RandomArticleRow = Record<string, unknown> & {
  id: string;
  user_tags?: string[];
};

const MAX_MINUTES_RE = /^[1-9]\d{0,4}$/;
const MAX_EXCLUDE_ID_LENGTH = 128;

export const GET: RequestHandler = async ({ locals, url }) => {
  if (!hasReadApiAuth(locals)) {
    throw error(401, 'Unauthorized');
  }

  const rawScope = url.searchParams.get('scope');
  const scope = rawScope === null ? 'saved' : rawScope.trim();
  if (scope !== 'saved' && scope !== 'unread') {
    return Response.json(
      { error: 'Invalid scope. Expected "saved" or "unread".' },
      { status: 400 },
    );
  }

  const rawMaxMinutes = url.searchParams.get('maxMinutes');
  let maxMinutes: number | undefined;
  if (rawMaxMinutes !== null) {
    const trimmed = rawMaxMinutes.trim();
    if (!MAX_MINUTES_RE.test(trimmed)) {
      return Response.json(
        { error: 'Invalid maxMinutes. Expected a positive integer.' },
        { status: 400 },
      );
    }
    maxMinutes = Number(trimmed);
  }

  const rawExcludeId = url.searchParams.get('excludeId')?.trim() ?? '';
  const excludeId =
    rawExcludeId.length > 0 && rawExcludeId.length <= MAX_EXCLUDE_ID_LENGTH
      ? rawExcludeId
      : '';
  const tagKey = normalizeArticleTagKey(url.searchParams.get('tag') ?? '');
  const unreadOnly = url.searchParams.get('unread') === '1';
  const inProgressOnly = url.searchParams.get('inProgress') === '1';

  const db = getDb();
  if (maxMinutes !== undefined && !hasArticleReadingTimeColumn(db)) {
    return Response.json({ article: null, totalMatching: 0 });
  }

  const now = Date.now();
  const whereParts: string[] = [];
  const params: Array<string | number> = [];

  if (scope === 'saved') {
    whereParts.push(
      'a.saved = 1',
      'a.hidden = 0',
      'a.thumbs_down = 0',
      'COALESCE(a.rejected, 0) = 0',
      '(a.snoozed_until IS NULL OR a.snoozed_until <= ?)',
    );
    params.push(now);
    if (unreadOnly) {
      whereParts.push('+a.read = 0');
    }
  } else {
    const globalFilter = buildGlobalStreamFilter({
      unreadOnly: true,
      referenceTimeMs: now,
    });
    whereParts.push(globalFilter.whereClause);
    params.push(...globalFilter.params);
  }

  if (inProgressOnly) {
    whereParts.push(
      'a.reading_progress_ratio >= 0.05 AND a.reading_progress_ratio < 0.95',
    );
  }

  if (tagKey) {
    whereParts.push(
      'EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)',
    );
    params.push(tagKey);
  }

  if (maxMinutes !== undefined) {
    whereParts.push(
      'a.reading_time_minutes IS NOT NULL AND a.reading_time_minutes <= ?',
    );
    params.push(maxMinutes);
  }

  if (excludeId) {
    whereParts.push('a.id != ?');
    params.push(excludeId);
    if (scope === 'unread') {
      // Another feed's copy of the excluded story is not a different article.
      whereParts.push(
        'a.story_key NOT IN (SELECT story_key FROM articles WHERE id = ?)',
      );
      params.push(excludeId);
    }
  }

  // The unread stream shows one card per story, so pick among stories there.
  // Only ids pass through the random sort; the full row is read afterwards.
  const picked = db
    .prepare(
      `
      SELECT a.id, COUNT(*) OVER () AS total
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${whereParts.join(' AND ')}
      ${scope === 'unread' ? 'GROUP BY a.story_key' : ''}
      ORDER BY random()
      LIMIT 1
    `,
    )
    .get(...params) as { id: string; total: number } | undefined;

  if (!picked) {
    return Response.json({ article: null, totalMatching: 0 });
  }

  const readingTimeExpr = readingTimeSelectExpression(db, 'a');
  const hideReasonExpr = buildOptionalHideReasonExpression('a');
  const stateChangedExpr = `CASE WHEN COALESCE(a.hidden, 0) = 1 OR COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1 THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) ELSE NULL END`;

  const row = db
    .prepare(
      `
      SELECT a.id, a.feed_id, a.title, a.author, a.categories, a.url,
             a.external_url, a.comments_url,
             a.summary, a.image_url, a.enclosure_url, a.enclosure_kind, a.enclosure_duration_seconds,
             a.published_at, a.fetched_at, a.updated_at,
             a.saved, a.read, a.read_at, a.hidden, a.rejected, a.thumbs_up, a.boosted, a.thumbs_down,
             a.cleared_at, a.snoozed_until, a.heuristic_score, a.combined_score,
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
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ?
    `,
    )
    .get(picked.id) as RandomArticleRow | undefined;

  if (!row) {
    return Response.json({ article: null, totalMatching: 0 });
  }

  const [enriched] = attachUserTagsToArticles([row], db);
  return Response.json({
    article: enriched ?? row,
    totalMatching: picked.total,
  });
};
