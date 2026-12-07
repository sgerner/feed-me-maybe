import type { RequestHandler } from './$types';
import { CUSTOM_AI_PROVIDER, getProviders } from '#lib/server/ai/models-dev.ts';

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const catalogProviders = await getProviders();
    const providers = [
      ...catalogProviders.filter((p) => p.id !== CUSTOM_AI_PROVIDER.id),
      CUSTOM_AI_PROVIDER,
    ];
    return Response.json({ providers });
  } catch (error: unknown) {
    return Response.json({
      providers: [CUSTOM_AI_PROVIDER],
      degraded: true,
      error:
        error instanceof Error && error.message
          ? error.message
          : 'Failed to load model registry',
    });
  }
};
