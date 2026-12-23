import type { RequestHandler } from './$types';
import {
  deleteArticleHighlight,
  HighlightError,
  updateArticleHighlight,
} from '#lib/server/highlights.ts';

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const highlightId = params.highlightId?.trim();
  if (!highlightId) {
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
    const highlight = updateArticleHighlight(id, highlightId, {
      note: payload.note,
    });
    return Response.json({ highlight });
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to update highlight' },
      { status: 500 },
    );
  }
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const highlightId = params.highlightId?.trim();
  if (!highlightId) {
    return Response.json(
      { error: 'Highlight id is required' },
      { status: 400 },
    );
  }

  try {
    const result = deleteArticleHighlight(id, highlightId);
    return Response.json(result);
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to delete highlight' },
      { status: 500 },
    );
  }
};
