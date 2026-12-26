import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import { SpeechError, synthesizeSpeech } from '#lib/server/speech.ts';
import { MAX_SPEECH_INPUT_LENGTH } from '#lib/speech-engine.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await readJsonObject(request);
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const voice = body?.voice ?? '';
  if (
    !text ||
    text.length > MAX_SPEECH_INPUT_LENGTH ||
    typeof voice !== 'string'
  ) {
    return Response.json({ error: 'Invalid request' }, { status: 400 });
  }
  try {
    const audio = await synthesizeSpeech(text, voice);
    return new Response(new Uint8Array(audio), {
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (!(error instanceof SpeechError)) throw error;
    return Response.json({ error: error.message }, { status: error.status });
  }
};
