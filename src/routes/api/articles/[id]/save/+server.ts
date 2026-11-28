import type { RequestHandler } from './$types';
import { dispatchManualArticleSave } from '#lib/server/webhooks.ts';

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'Article id is required' }, { status: 400 });
  }

  try {
    const result = await dispatchManualArticleSave(id);
    return Response.json({
      success: true,
      queued: result.queued,
      deliveryIds: result.deliveryIds,
    });
  } catch (err: any) {
    if (err instanceof Error && err.message === 'Article not found') {
      return Response.json({ error: 'Article not found' }, { status: 404 });
    }
    return Response.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Failed to send article to external service',
      },
      { status: 500 },
    );
  }
};
