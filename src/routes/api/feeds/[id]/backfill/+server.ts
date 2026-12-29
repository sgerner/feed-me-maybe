import type { RequestHandler } from './$types';
import {
  DEFAULT_BACKFILL_MAX_PAGES,
  backfillFeedArchive,
  normalizeBackfillMaxPages,
} from '#lib/server/feed/backfill.ts';
import { getFeedExists } from '#lib/server/feed-management.ts';

async function parseBackfillOptions(request: Request): Promise<{
  maxPages: number;
}> {
  try {
    const body = (await request.json()) as { maxPages?: unknown } | null;
    if (body && typeof body === 'object' && body.maxPages !== undefined) {
      return { maxPages: normalizeBackfillMaxPages(body.maxPages) };
    }
  } catch {
    // Empty or non-JSON body falls back to default page limit.
  }
  return { maxPages: DEFAULT_BACKFILL_MAX_PAGES };
}

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feed = getFeedExists(params.id);
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }
  if (!feed.enabled) {
    return Response.json(
      {
        error: 'Feed is paused. Enable it before fetching older posts.',
        reason: 'feed_disabled',
      },
      { status: 409 },
    );
  }

  const { maxPages } = await parseBackfillOptions(request);
  const result = await backfillFeedArchive({
    feedId: feed.id,
    maxPages,
  });

  if (!result.ok) {
    return Response.json(
      {
        error: result.error,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.pagesFetched !== undefined
          ? { pagesFetched: result.pagesFetched }
          : {}),
        ...(result.articlesFound !== undefined
          ? { articlesFound: result.articlesFound }
          : {}),
        ...(result.articlesNew !== undefined
          ? { articlesNew: result.articlesNew }
          : {}),
        ...(result.nextPageUrl !== undefined
          ? { nextPageUrl: result.nextPageUrl }
          : {}),
        ...(result.autoMarkReadDays !== undefined
          ? { autoMarkReadDays: result.autoMarkReadDays }
          : {}),
      },
      { status: result.status },
    );
  }

  return Response.json(result, { status: 200 });
};
