import type { RequestHandler } from './$types';
import { HighlightError, reviewHighlight } from '#lib/server/highlights.ts';

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json(
      { error: 'Highlight id is required' },
      { status: 400 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json(
      { error: 'Request body must be a JSON object' },
      { status: 400 },
    );
  }

  const payload = body as Record<string, unknown>;

  try {
    const highlight = reviewHighlight(id, payload.action);
    return Response.json(
      { highlight },
      {
        headers: {
          'Cache-Control': 'no-store',
        },
      },
    );
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to update review schedule' },
      { status: 500 },
    );
  }
};
