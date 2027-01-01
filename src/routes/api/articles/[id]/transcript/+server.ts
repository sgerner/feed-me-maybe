import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  SafeFetchError,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import {
  normalizeEnclosureType,
  safeEnclosureHttpUrl,
} from '#lib/utils/enclosure.ts';
import {
  SUPPORTED_PODCAST_TRANSCRIPT_MIME_TYPES,
  isSupportedTranscriptMimeType,
  parsePodcastTranscript,
} from '#lib/utils/podcast-transcript.ts';

const MAX_TRANSCRIPT_RESPONSE_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_FETCH_TIMEOUT_MS = 10_000;
// Object stores and static hosts often mislabel .vtt/.srt files.
const ALLOWED_TRANSCRIPT_CONTENT_TYPES = [
  ...SUPPORTED_PODCAST_TRANSCRIPT_MIME_TYPES,
  'application/octet-stream',
  'binary/octet-stream',
  'application/x-srt',
  'text/x-srt',
];

function hasArticleColumn(
  db: ReturnType<typeof getDb>,
  columnName: string,
): boolean {
  const columns = db.prepare('PRAGMA table_info(articles)').all() as Array<{
    name: string;
  }>;
  return columns.some((column) => column.name === columnName);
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
  const hasTranscriptUrl = hasArticleColumn(db, 'enclosure_transcript_url');
  const hasTranscriptType = hasArticleColumn(db, 'enclosure_transcript_type');

  const row = db
    .prepare(
      `SELECT id,
              ${hasTranscriptUrl ? 'enclosure_transcript_url' : 'NULL AS enclosure_transcript_url'},
              ${hasTranscriptType ? 'enclosure_transcript_type' : 'NULL AS enclosure_transcript_type'}
       FROM articles
       WHERE id = ?`,
    )
    .get(id) as
    | {
        id: string;
        enclosure_transcript_url: string | null;
        enclosure_transcript_type: string | null;
      }
    | undefined;

  if (!row) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const transcriptUrl = safeEnclosureHttpUrl(row.enclosure_transcript_url);
  const transcriptType = normalizeEnclosureType(row.enclosure_transcript_type);
  if (!transcriptUrl || !isSupportedTranscriptMimeType(transcriptType)) {
    return Response.json({ format: null, timed: false, cues: [] });
  }

  let rawText: string;
  let responseContentType: string | null;
  try {
    const { response } = await fetchSafe(
      transcriptUrl,
      {
        headers: {
          Accept:
            'text/vtt, application/x-subrip;q=0.9, application/srt;q=0.9, application/json;q=0.8, text/plain;q=0.7, text/html;q=0.6',
        },
        signal: AbortSignal.timeout(TRANSCRIPT_FETCH_TIMEOUT_MS),
      },
      {
        maxBytes: MAX_TRANSCRIPT_RESPONSE_BYTES,
        allowedContentTypes: ALLOWED_TRANSCRIPT_CONTENT_TYPES,
      },
    );

    if (!response.ok) {
      return Response.json(
        { error: `Failed to fetch transcript (HTTP ${response.status})` },
        { status: 502 },
      );
    }

    responseContentType = response.headers.get('content-type');
    rawText = await readResponseText(response, MAX_TRANSCRIPT_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof SafeFetchError) {
      if (err.code === 'private_network' || err.code === 'invalid_url') {
        return Response.json({ error: err.message }, { status: 400 });
      }
      if (err.code === 'response_too_large') {
        return Response.json({ error: err.message }, { status: 413 });
      }
      return Response.json({ error: err.message }, { status: 502 });
    }
    return Response.json(
      { error: 'Failed to fetch podcast transcript' },
      { status: 502 },
    );
  }

  const normalized = parsePodcastTranscript(
    rawText,
    responseContentType,
    transcriptType,
  );
  if (!normalized || normalized.cues.length === 0) {
    return Response.json(
      { error: 'Invalid podcast transcript payload' },
      { status: 502 },
    );
  }

  return Response.json(normalized, {
    headers: {
      'Cache-Control': 'private, max-age=300',
    },
  });
};
