import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyFilterRulesRetroactively,
  undoRetroactiveFilterRuleRun,
} from '#lib/server/feed/filter-rules.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';

function getActiveFeedId(feedId: string): string | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id
       FROM feeds
       WHERE id = ?
         AND ${excludeSavedPagesFeedSql(undefined, db)}`,
    )
    .get(feedId) as { id: string } | undefined;
  return row?.id ?? null;
}

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feedId = getActiveFeedId(params.id);
  if (!feedId) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const db = getDb();
  const result = applyFilterRulesRetroactively(db, {
    scope: 'feed',
    feedId,
  });

  return Response.json(result);
};

export const DELETE: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feedId = getActiveFeedId(params.id);
  if (!feedId) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
  if (!runId) {
    return Response.json(
      { error: 'runId must be a non-empty string', field: 'runId' },
      { status: 400 },
    );
  }

  const db = getDb();
  const result = undoRetroactiveFilterRuleRun(db, {
    scope: 'feed',
    feedId,
    runId,
  });

  return Response.json(result);
};
