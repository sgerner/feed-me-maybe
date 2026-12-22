import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import { SavePageError, saveWebPageByUrl } from '#lib/server/saved-pages.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  try {
    const result = await saveWebPageByUrl(body.url);
    return Response.json(
      {
        article: result.article,
        alreadyExisted: result.alreadyExisted,
        serverRevision: result.serverRevision,
      },
      { status: result.alreadyExisted ? 200 : 201 },
    );
  } catch (error) {
    if (error instanceof SavePageError) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    return Response.json({ error: 'Failed to save web page' }, { status: 500 });
  }
};
