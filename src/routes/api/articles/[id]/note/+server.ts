import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { validateArticleNote } from '#lib/utils/article-note.ts';

async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export const PATCH: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const body = await readJsonBody(request);
  if (!body || !('note' in body)) {
    return Response.json(
      { error: 'Request body must include a note string' },
      { status: 400 },
    );
  }

  const validated = validateArticleNote(body.note);
  if (!validated.ok) {
    return Response.json({ error: validated.error }, { status: 400 });
  }

  const db = getDb();
  const existing = db.prepare('SELECT id FROM articles WHERE id = ?').get(id);
  if (!existing) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const note = validated.value;
  const noteUpdatedAt = note.length > 0 ? new Date().toISOString() : null;

  db.prepare(
    'UPDATE articles SET note = ?, note_updated_at = ? WHERE id = ?',
  ).run(note, noteUpdatedAt, id);

  return Response.json({
    articleId: id,
    note,
    noteUpdatedAt,
  });
};
