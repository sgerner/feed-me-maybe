import type { RequestHandler } from './$types';
import { FeedMergeError, mergeFeeds } from '#lib/server/feed-merge.ts';

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: 'Invalid JSON request body' },
      { status: 400 },
    );
  }

  const targetFeedId =
    body &&
    typeof body === 'object' &&
    'targetFeedId' in body &&
    typeof (body as { targetFeedId: unknown }).targetFeedId === 'string'
      ? (body as { targetFeedId: string }).targetFeedId.trim()
      : '';

  if (!targetFeedId) {
    return Response.json(
      { error: 'Target feed ID is required.' },
      { status: 400 },
    );
  }

  try {
    const result = mergeFeeds(params.id, targetFeedId);
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof FeedMergeError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
};
