import type { RequestHandler } from './$types';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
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
    beforeRetry: () =>
      isRankingProviderConfigured()
        ? null
        : Response.json(
            {
              error:
                'Configure credentials for the active ranking provider before retrying.',
            },
            { status: 409 },
          ),
    retry: ({ limit }) => retryFailedJevJobs({ limit }),
  });
