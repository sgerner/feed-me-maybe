import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  deleteOpmlSubscription,
  updateOpmlSubscription,
} from '#lib/server/opml-subscriptions.ts';

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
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

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { enabled, title, category } = body;
  if (enabled === undefined && title === undefined && category === undefined) {
    return Response.json(
      { error: 'At least one field to update is required' },
      { status: 400 },
    );
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return Response.json(
      { error: 'enabled must be a boolean' },
      { status: 400 },
    );
  }
  if (title !== undefined && typeof title !== 'string') {
    return Response.json({ error: 'title must be a string' }, { status: 400 });
  }
  if (category !== undefined && typeof category !== 'string') {
    return Response.json(
      { error: 'category must be a string' },
      { status: 400 },
    );
  }

  const subscription = updateOpmlSubscription(id, {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(category !== undefined ? { category } : {}),
  });
  if (!subscription) {
    return Response.json(
      { error: 'OPML subscription not found' },
      { status: 404 },
    );
  }

  return Response.json({ subscription });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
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

  const deleted = deleteOpmlSubscription(id);
  if (!deleted) {
    return Response.json(
      { error: 'OPML subscription not found' },
      { status: 404 },
    );
  }

  return Response.json({ deleted: true, id });
};
