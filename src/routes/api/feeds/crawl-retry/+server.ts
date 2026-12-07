import type { RequestHandler } from './$types';
import {
  MAX_MANUAL_CRAWL_RETRY_BATCH,
  retryFailedArticleCrawls,
} from '#lib/server/feed/job-queue.ts';
import { handleManualRetryPost } from '#lib/server/feed/manual-retry.ts';

export const POST: RequestHandler = ({ locals, request }) =>
  handleManualRetryPost({
    locals,
    request,
    maxLimit: MAX_MANUAL_CRAWL_RETRY_BATCH,
    allowFeedId: true,
    ensureInitialized: false,
    retry: ({ feedId, limit }) =>
      retryFailedArticleCrawls({
        ...(feedId ? { feedId } : {}),
        limit,
        includePermanent: true,
      }),
  });
