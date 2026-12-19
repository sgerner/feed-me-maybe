import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  fetchRemoteOpml,
  importOpml,
  OpmlValidationError,
} from '#lib/server/opml.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { opml, url, selectedFeedUrls } = body;
  const hasRemoteUrl = url !== undefined && url !== null;
  if (!hasRemoteUrl && (typeof opml !== 'string' || !opml)) {
    return Response.json({ error: 'OPML content required' }, { status: 400 });
  }
  if (hasRemoteUrl && (typeof url !== 'string' || !url.trim())) {
    return Response.json(
      { error: 'Remote OPML URL is required' },
      { status: 400 },
    );
  }
  if (
    selectedFeedUrls !== undefined &&
    (!Array.isArray(selectedFeedUrls) ||
      !selectedFeedUrls.every((entry) => typeof entry === 'string'))
  ) {
    return Response.json(
      { error: 'selectedFeedUrls must be an array of URLs' },
      { status: 400 },
    );
  }

  try {
    const opmlXml =
      typeof url === 'string' && url.trim()
        ? await fetchRemoteOpml(url)
        : (opml as string);
    const result = importOpml(
      opmlXml,
      selectedFeedUrls !== undefined ? { selectedFeedUrls } : undefined,
    );
    return Response.json(result);
  } catch (err: unknown) {
    if (err instanceof OpmlValidationError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
};
