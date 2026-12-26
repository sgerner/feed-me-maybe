import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import { OpmlValidationError } from '#lib/server/opml.ts';
import {
  createOpmlSubscription,
  listOpmlSubscriptions,
} from '#lib/server/opml-subscriptions.ts';

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return Response.json({
    subscriptions: listOpmlSubscriptions(),
  });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { url, title, category, enabled, syncNow } = body;
  if (typeof url !== 'string' || !url.trim()) {
    return Response.json(
      { error: 'Remote OPML URL is required' },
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
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return Response.json(
      { error: 'enabled must be a boolean' },
      { status: 400 },
    );
  }
  if (syncNow !== undefined && typeof syncNow !== 'boolean') {
    return Response.json(
      { error: 'syncNow must be a boolean' },
      { status: 400 },
    );
  }

  try {
    const result = await createOpmlSubscription({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(syncNow !== undefined ? { syncNow } : {}),
    });
    return Response.json(result, { status: result.created ? 201 : 200 });
  } catch (err: unknown) {
    if (err instanceof OpmlValidationError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
};
