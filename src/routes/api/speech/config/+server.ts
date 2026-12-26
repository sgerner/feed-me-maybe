import type { RequestHandler } from './$types';
import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { saveSpeechConfig, SpeechError } from '#lib/server/speech.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }
  ensureDatabaseInitialized();
  try {
    return Response.json(saveSpeechConfig(body));
  } catch (error) {
    if (!(error instanceof SpeechError)) throw error;
    return Response.json({ error: error.message }, { status: error.status });
  }
};
