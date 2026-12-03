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
    if (result.queued === 0 && result.failed > 0) {
      return Response.json(
        {
          error:
            result.errors[0] ||
            'Failed to send article to external service due to unreadable webhook credentials',
          queued: 0,
          failed: result.failed,
          deliveryIds: result.deliveryIds,
        },
        { status: 409 },
      );
    }
    return Response.json({
      success: true,
      queued: result.queued,
      ...(result.failed > 0
        ? { failed: result.failed, warning: result.errors[0] }
        : {}),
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
