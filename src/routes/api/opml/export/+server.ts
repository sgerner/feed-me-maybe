import type { RequestHandler } from './$types';
import { exportOpml, type OpmlExportOptions } from '#lib/server/opml.ts';

function parseFeedIdParams(
  searchParams: URLSearchParams,
): string[] | undefined {
  const hasIdParam = searchParams.has('id') || searchParams.has('ids');
  if (!hasIdParam) return undefined;
  const collected: string[] = [];
  for (const raw of [
    ...searchParams.getAll('id'),
    ...searchParams.getAll('ids'),
  ]) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) collected.push(trimmed);
    }
  }
  return collected;
}

export const GET: RequestHandler = async ({ locals, url }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const searchParams = url?.searchParams;
  const options: OpmlExportOptions = {};

  if (searchParams) {
    const statusParam = searchParams.get('status')?.trim().toLowerCase();
    if (statusParam === 'active' || statusParam === 'all') {
      options.status = statusParam;
    }
    if (searchParams.get('uncategorized') === '1') {
      options.uncategorized = true;
    } else if (searchParams.has('category')) {
      options.category = searchParams.get('category');
    }
    const feedIds = parseFeedIdParams(searchParams);
    if (feedIds !== undefined) {
      options.feedIds = feedIds;
    }
  }

  const opml = exportOpml(options);

  return new Response(opml, {
    headers: {
      'Content-Type': 'text/xml',
      'Content-Disposition': 'attachment; filename="feed-me-maybe-export.opml"',
    },
  });
};
