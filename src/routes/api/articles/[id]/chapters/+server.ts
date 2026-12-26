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
  isSupportedChaptersMimeType,
  parsePodcastChaptersJson,
} from '#lib/utils/podcast-chapters.ts';

const MAX_CHAPTERS_RESPONSE_BYTES = 512 * 1024;
const CHAPTERS_FETCH_TIMEOUT_MS = 10_000;
const ALLOWED_CHAPTERS_CONTENT_TYPES = [
  'application/json+chapters',
  'application/json',
  'text/plain',
] as const;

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
  const hasChaptersUrl = hasArticleColumn(db, 'enclosure_chapters_url');
  const hasChaptersType = hasArticleColumn(db, 'enclosure_chapters_type');

  const row = db
    .prepare(
      `SELECT id,
              ${hasChaptersUrl ? 'enclosure_chapters_url' : 'NULL AS enclosure_chapters_url'},
              ${hasChaptersType ? 'enclosure_chapters_type' : 'NULL AS enclosure_chapters_type'}
       FROM articles
       WHERE id = ?`,
    )
    .get(id) as
    | {
        id: string;
        enclosure_chapters_url: string | null;
        enclosure_chapters_type: string | null;
      }
    | undefined;

  if (!row) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const chaptersUrl = safeEnclosureHttpUrl(row.enclosure_chapters_url);
  const chaptersType = normalizeEnclosureType(row.enclosure_chapters_type);
  if (!chaptersUrl || !isSupportedChaptersMimeType(chaptersType)) {
    return Response.json({ version: null, chapters: [] });
  }

  let rawText: string;
  try {
    const { response } = await fetchSafe(
      chaptersUrl,
      {
        headers: {
          Accept: 'application/json+chapters, application/json;q=0.9',
        },
        signal: AbortSignal.timeout(CHAPTERS_FETCH_TIMEOUT_MS),
      },
      {
        maxBytes: MAX_CHAPTERS_RESPONSE_BYTES,
        allowedContentTypes: ALLOWED_CHAPTERS_CONTENT_TYPES,
      },
    );

    if (!response.ok) {
      return Response.json(
        { error: `Failed to fetch chapters (HTTP ${response.status})` },
        { status: 502 },
      );
    }

    rawText = await readResponseText(response, MAX_CHAPTERS_RESPONSE_BYTES);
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
      { error: 'Failed to fetch podcast chapters' },
      { status: 502 },
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return Response.json(
      { error: 'Invalid podcast chapters JSON' },
      { status: 502 },
    );
  }

  const normalized = parsePodcastChaptersJson(parsedJson);
  if (!normalized) {
    return Response.json(
      { error: 'Invalid podcast chapters payload' },
      { status: 502 },
    );
  }

  return Response.json(normalized, {
    headers: {
      'Cache-Control': 'private, max-age=300',
    },
  });
};
