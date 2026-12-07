import type { RequestHandler } from './$types';
import {
  MAX_MANUAL_JEV_RETRY_BATCH,
  retryFailedJevJobs,
} from '#lib/server/feed/job-queue.ts';
import { handleManualRetryPost } from '#lib/server/feed/manual-retry.ts';

export const POST: RequestHandler = ({ locals, request }) =>
  handleManualRetryPost({
    locals,
    request,
    maxLimit: MAX_MANUAL_JEV_RETRY_BATCH,
    allowFeedId: false,
    ensureInitialized: true,
    retry: ({ limit }) => retryFailedJevJobs({ limit }),
  });
