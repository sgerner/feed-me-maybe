import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  fetchRemoteOpmlWithSource,
  OpmlValidationError,
  previewOpml,
} from '#lib/server/opml.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { opml, url } = body;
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

  try {
    const remoteFetch =
      typeof url === 'string' && url.trim()
        ? await fetchRemoteOpmlWithSource(url)
        : null;
    const opmlXml = remoteFetch ? remoteFetch.xml : (opml as string);
    const preview = previewOpml(opmlXml);
    return Response.json({
      ...preview,
      ...(remoteFetch
        ? {
            resolvedUrl: remoteFetch.resolvedUrl,
            ...(remoteFetch.discoveredFromUrl
              ? { discoveredFromUrl: remoteFetch.discoveredFromUrl }
              : {}),
          }
        : {}),
    });
  } catch (err: unknown) {
    if (err instanceof OpmlValidationError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
};
