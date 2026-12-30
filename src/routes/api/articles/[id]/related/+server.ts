import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getRelatedReading } from '#lib/server/related-reading.ts';

export const GET: RequestHandler = ({ locals, params }) => {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  const articles = getRelatedReading(getDb(), params.id, Date.now());
  return articles === null
    ? Response.json({ error: 'Article not found' }, { status: 404, headers })
    : Response.json({ articles }, { headers });
};
