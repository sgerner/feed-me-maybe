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
          delivered: 0,
          retrying: 0,
          failed: result.failed,
          deliveryIds: result.deliveryIds,
        },
        { status: 409 },
      );
    }

    const statusSuffix =
      typeof result.lastStatus === 'number'
        ? ` (HTTP ${result.lastStatus})`
        : '';
    const retryMessage =
      result.retrying > 0
        ? `External save queued for retry${statusSuffix}`
        : undefined;
    const failureMessage =
      result.failed > 0
        ? result.errors[0] || `External save failed${statusSuffix}`
        : undefined;

    return Response.json({
      success:
        result.failed === 0 &&
        result.retrying === 0 &&
        (result.delivered > 0 || result.queued === 0),
      queued: result.queued,
      delivered: result.delivered,
      retrying: result.retrying,
      failed: result.failed,
      ...(typeof result.lastStatus === 'number'
        ? { status: result.lastStatus }
        : {}),
      ...(result.retrying > 0 && result.failed === 0 && retryMessage
        ? { warning: retryMessage }
        : {}),
      ...(result.failed > 0 && result.delivered === 0 && result.retrying === 0
        ? { error: failureMessage }
        : {}),
      ...(result.failed > 0 && (result.delivered > 0 || result.retrying > 0)
        ? { warning: failureMessage }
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
