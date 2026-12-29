import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  ArticleStateError,
  captureStateSnapshot,
  getServerStateWatermark,
  markArticlesReadByScope,
  verifyClientStateAnchor,
} from '#lib/server/article-state.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const clientAnchor =
    request?.headers?.get('x-offline-state-anchor') ??
    (typeof body.stateHistoryAnchor === 'string'
      ? body.stateHistoryAnchor
      : undefined);

  try {
    const headerKey = request.headers.get('idempotency-key') || undefined;
    const key = body.idempotencyKey ?? headerKey;
    if (key !== undefined && (typeof key !== 'string' || key.length > 200)) {
      throw new ArticleStateError(
        'idempotencyKey must be a string of at most 200 characters',
        400,
      );
    }

    const db = getDb();
    const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);
    const preSnapshot = captureStateSnapshot(db);

    const result = markArticlesReadByScope({
      feedId: body.feedId as string | null | undefined,
      category: body.category as string | null | undefined,
      searchQuery: body.searchQuery as string | null | undefined,
      savedSearchId: body.savedSearchId as string | null | undefined,
      olderThanDays: body.olderThanDays as number | null | undefined,
      snapshotAt: body.snapshotAt as number | null | undefined,
      dryRun: body.dryRun as boolean | undefined,
      idempotencyKey: typeof key === 'string' ? key : undefined,
      loadedArticleIds: body.loadedArticleIds,
    });

    const postSnapshot = captureStateSnapshot(db);
    return Response.json({
      ...result,
      previousServerRevision: preSnapshot.revision,
      serverRevision: postSnapshot.revision,
      stateLineageId: postSnapshot.stateLineageId,
      previousStateHistoryAnchor: preSnapshot.historyAnchor,
      stateHistoryAnchor: postSnapshot.historyAnchor,
      ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Invalid mark-read request';
    const status =
      error instanceof ArticleStateError && error.status ? error.status : 400;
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
