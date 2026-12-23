import type { RequestHandler } from './$types';
import { listUserTags } from '#lib/server/article-tags.ts';

export const GET: RequestHandler = async ({ locals, url }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const savedOnly = url.searchParams.get('saved') === '1';
  const tags = listUserTags(undefined, { savedOnly });
  return Response.json({ tags });
};
