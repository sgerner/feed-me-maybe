import type { RequestHandler } from './$types';
import {
  addArticleTag,
  ArticleNotFoundError,
  ArticleTagValidationError,
  getArticleTags,
  removeArticleTag,
  replaceArticleTags,
} from '#lib/server/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';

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

function handleTagError(err: unknown): Response {
  if (err instanceof ArticleNotFoundError) {
    return Response.json({ error: err.message }, { status: 404 });
  }
  if (err instanceof ArticleTagValidationError) {
    return Response.json({ error: err.message }, { status: 400 });
  }
  return Response.json(
    {
      error:
        err instanceof Error ? err.message : 'Failed to update article tags',
    },
    { status: 500 },
  );
}

export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const db = getDb();
  const existing = db.prepare('SELECT 1 FROM articles WHERE id = ?').get(id);
  if (!existing) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  return Response.json({
    articleId: id,
    tags: getArticleTags(id, db),
  });
};

export const PUT: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const body = await readJsonBody(request);
  if (!body || !('tags' in body)) {
    return Response.json(
      { error: 'Request body must include a tags array' },
      { status: 400 },
    );
  }

  try {
    const tags = replaceArticleTags(id, body.tags);
    return Response.json({ articleId: id, tags });
  } catch (err) {
    return handleTagError(err);
  }
};

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const body = await readJsonBody(request);
  if (!body || !('tag' in body)) {
    return Response.json(
      { error: 'Request body must include a tag string' },
      { status: 400 },
    );
  }

  try {
    const tags = addArticleTag(id, body.tag);
    return Response.json({ articleId: id, tags });
  } catch (err) {
    return handleTagError(err);
  }
};

export const DELETE: RequestHandler = async ({
  params,
  locals,
  request,
  url,
}) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  const queryTag = url.searchParams.get('tag');
  const body = queryTag !== null ? null : await readJsonBody(request);
  const rawTag = queryTag !== null ? queryTag : body?.tag;

  if (rawTag === undefined) {
    return Response.json(
      { error: 'Tag to remove is required' },
      { status: 400 },
    );
  }

  try {
    const tags = removeArticleTag(id, rawTag);
    return Response.json({ articleId: id, tags });
  } catch (err) {
    return handleTagError(err);
  }
};
