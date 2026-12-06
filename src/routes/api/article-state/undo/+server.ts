import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  ArticleStateError,
  captureStateSnapshot,
  getServerStateWatermark,
  undoArticleState,
  verifyClientStateAnchor,
} from '#lib/server/article-state.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  let clientAnchor =
    request?.headers?.get('x-offline-state-anchor') ?? undefined;
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Request body must be an object');
    }
    const values = body as Record<string, unknown>;
    if (
      clientAnchor === undefined &&
      typeof values.stateHistoryAnchor === 'string'
    ) {
      clientAnchor = values.stateHistoryAnchor;
    }
    const operationId = values.operationId;
    const idempotencyKey = values.idempotencyKey;
    if (
      (operationId !== undefined && typeof operationId !== 'string') ||
      (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') ||
      (typeof operationId !== 'string' && typeof idempotencyKey !== 'string')
    ) {
      return Response.json(
        { error: 'operationId or idempotencyKey is required' },
        { status: 400 },
      );
    }
    return Response.json(
      undoArticleState({
        operationId: operationId as string | undefined,
        idempotencyKey: idempotencyKey as string | undefined,
        ...(values.visibleArticleIds !== undefined
          ? { visibleArticleIds: values.visibleArticleIds }
          : {}),
        ...(clientAnchor !== undefined
          ? { stateHistoryAnchor: clientAnchor }
          : {}),
      }),
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Undo failed';
    const status =
      error instanceof ArticleStateError && error.status
        ? error.status
        : message.includes('not found')
          ? 404
          : 400;
    const includeStateMeta = status === 404 || status === 409;
    const db = includeStateMeta ? getDb() : null;
    const errSnapshot = db ? captureStateSnapshot(db) : null;
    const serverStateAt = includeStateMeta
      ? getServerStateWatermark()
      : undefined;
    const stateAnchorPresent = db
      ? verifyClientStateAnchor(clientAnchor, db)
      : undefined;
    return Response.json(
      {
        error: message,
        ...(serverStateAt !== undefined ? { serverStateAt } : {}),
        ...(errSnapshot
          ? {
              serverRevision: errSnapshot.revision,
              stateLineageId: errSnapshot.stateLineageId,
              stateHistoryAnchor: errSnapshot.historyAnchor,
            }
          : {}),
        ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
      },
      { status },
    );
  }
};
