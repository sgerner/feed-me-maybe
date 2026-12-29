import type { RequestHandler } from './$types';
import { getRankingProvider } from '#lib/server/ranking-provider.ts';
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
    beforeRetry: () => {
      const provider = getRankingProvider();
      if (isRankingProviderConfigured(provider)) return null;
      return Response.json(
        {
          error:
            provider === 'local'
              ? 'Local ranking is active. There are no external ranking jobs to retry.'
              : 'Configure credentials for the active ranking provider before retrying.',
        },
        { status: 409 },
      );
    },
    retry: ({ limit }) => retryFailedJevJobs({ limit }),
  });
