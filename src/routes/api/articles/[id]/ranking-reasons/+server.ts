import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getArticleRankingReasons } from '#lib/server/preferences.ts';

export const GET: RequestHandler = ({ locals, params }) => {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  }

  const db = getDb();
  const reasons = db
    .transaction(() => getArticleRankingReasons(params.id, db))
    .deferred();
  return reasons
    ? Response.json(reasons, { headers })
    : Response.json({ error: 'Article not found' }, { status: 404, headers });
};
