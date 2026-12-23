import type { RequestHandler } from './$types';
import {
  createArticleHighlight,
  HighlightError,
  listArticleHighlightsOrThrow,
} from '#lib/server/highlights.ts';

export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  try {
    const highlights = listArticleHighlightsOrThrow(id);
    return Response.json({ highlights });
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to load article highlights' },
      { status: 500 },
    );
  }
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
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
    const highlight = createArticleHighlight(id, {
      quoteText: payload.quoteText,
      prefixText: payload.prefixText,
      suffixText: payload.suffixText,
      note: payload.note,
      bodyOrigin: payload.bodyOrigin,
    });
    return Response.json({ highlight }, { status: 201 });
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to save highlight' },
      { status: 500 },
    );
  }
};
