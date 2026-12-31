import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyFilterRulesRetroactively,
  undoRetroactiveFilterRuleRun,
} from '#lib/server/feed/filter-rules.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const result = applyFilterRulesRetroactively(db, {
    scope: 'global',
  });

  return Response.json(result);
};

export const DELETE: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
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
    scope: 'global',
    runId,
  });

  return Response.json(result);
};
