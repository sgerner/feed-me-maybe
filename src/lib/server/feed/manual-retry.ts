import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';

export type ManualRetryPostOptions = {
  locals: { sessionId?: string | null };
  request?: Request;
  maxLimit: number;
  allowFeedId?: boolean;
  ensureInitialized?: boolean;
  beforeRetry?: () => Response | null | undefined;
  retry: (params: { limit: number; feedId?: string }) => number;
};

export async function handleManualRetryPost({
  locals,
  request,
  maxLimit,
  allowFeedId = false,
  ensureInitialized = false,
  beforeRetry,
  retry,
}: ManualRetryPostOptions): Promise<Response> {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let limit = maxLimit;
  let feedId: string | undefined;
  if (request) {
    const rawBody = await request.text();
    if (rawBody.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return Response.json(
          { error: 'Invalid request body' },
          { status: 400 },
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Response.json(
          { error: 'Invalid request body' },
          { status: 400 },
        );
      }
      const candidate = parsed as { limit?: unknown; feedId?: unknown };
      if (candidate.limit !== undefined) {
        if (
          typeof candidate.limit !== 'number' ||
          !Number.isInteger(candidate.limit) ||
          candidate.limit < 1
        ) {
          return Response.json(
            { error: 'limit must be a positive integer' },
            { status: 400 },
          );
        }
        limit = Math.min(maxLimit, candidate.limit);
      }
      if (allowFeedId && candidate.feedId !== undefined) {
        if (typeof candidate.feedId !== 'string' || !candidate.feedId.trim()) {
          return Response.json(
            { error: 'feedId must be a non-empty string' },
            { status: 400 },
          );
        }
        feedId = candidate.feedId.trim();
      }
    }
  }

  if (ensureInitialized) {
    ensureDatabaseInitialized();
  }
  const blockedResponse = beforeRetry?.();
  if (blockedResponse) {
    return blockedResponse;
  }
  const retried = retry({
    ...(feedId ? { feedId } : {}),
    limit,
  });
  if (retried > 0) {
    wakePoller();
  } else {
    scheduleNextPoll();
  }

  return Response.json({
    success: true,
    retried,
    queued: retried,
    queuedCount: retried,
    limit,
  });
}
