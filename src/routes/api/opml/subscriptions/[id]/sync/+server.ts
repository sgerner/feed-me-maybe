import type { RequestHandler } from './$types';
import {
  getOpmlSubscriptionById,
  syncOpmlSubscription,
} from '#lib/server/opml-subscriptions.ts';

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = typeof params.id === 'string' ? params.id.trim() : '';
  if (!id) {
    return Response.json(
      { error: 'Subscription ID required' },
      { status: 400 },
    );
  }

  const existing = getOpmlSubscriptionById(id);
  if (!existing) {
    return Response.json(
      { error: 'OPML subscription not found' },
      { status: 404 },
    );
  }

  const result = await syncOpmlSubscription(id);
  return Response.json(result);
};
