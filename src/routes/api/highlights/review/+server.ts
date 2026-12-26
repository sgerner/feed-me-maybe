import type { RequestHandler } from './$types';
import {
  DEFAULT_DAILY_REVIEW_LIMIT,
  HighlightError,
  listDueHighlights,
  MAX_DAILY_REVIEW_LIMIT,
} from '#lib/server/highlights.ts';

export const GET: RequestHandler = async ({ url, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_DAILY_REVIEW_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const parsed = Number.parseInt(rawLimit, 10);
    if (
      !Number.isFinite(parsed) ||
      parsed <= 0 ||
      String(parsed) !== rawLimit.trim()
    ) {
      return Response.json(
        { error: 'limit must be a positive integer' },
        { status: 400 },
      );
    }
    limit = Math.min(parsed, MAX_DAILY_REVIEW_LIMIT);
  }

  const rawSince = url.searchParams.get('since');
  let since: number | undefined;
  if (rawSince !== null) {
    since = Number(rawSince);
    if (!Number.isSafeInteger(since) || since < 0) {
      return Response.json(
        { error: 'since must be a timestamp in milliseconds' },
        { status: 400 },
      );
    }
  }

  try {
    const result = listDueHighlights({ limit, since });
    return Response.json(result, {
      headers: {
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to load review queue' },
      { status: 500 },
    );
  }
};
