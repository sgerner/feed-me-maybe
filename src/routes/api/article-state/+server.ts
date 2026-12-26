import type { RequestHandler } from './$types';
import { isValidArticleSnoozeTimestamp } from '#lib/article-snooze.ts';
import { getDb } from '#lib/server/db/index.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  applyArticleState,
  ARTICLE_STATE_ACTIONS,
  ArticleStateError,
  captureStateSnapshot,
  getServerStateWatermark,
  verifyClientStateAnchor,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';

function actionFromBody(body: Record<string, unknown>): ArticleStateAction {
  if (typeof body.action === 'string') {
    if (!ARTICLE_STATE_ACTIONS.includes(body.action as ArticleStateAction)) {
      throw new ArticleStateError('Unsupported article state action');
    }
    return body.action as ArticleStateAction;
  }

  // Accept the more declarative shape for API consumers while keeping each
  // operation atomic and easy to replay: { state: { read: true } }.
  const state = body.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new ArticleStateError('action is required');
  }
  const entries = Object.entries(state as Record<string, unknown>);
  if (entries.length !== 1) {
    throw new ArticleStateError('state must contain exactly one field');
  }
  const [field, value] = entries[0];
  if (typeof value !== 'boolean') {
    throw new ArticleStateError(`${field} must be a boolean`);
  }
  const actions: Record<string, ArticleStateAction> = {
    read: value ? 'read' : 'unread',
    saved: value ? 'save' : 'unsave',
    hidden: value ? 'hide' : 'unhide',
    rejected: value ? 'reject' : 'unreject',
    thumbsUp: value ? 'thumbs_up' : 'unthumbs_up',
    thumbs_up: value ? 'thumbs_up' : 'unthumbs_up',
  };
  const action = actions[field];
  if (!action) throw new ArticleStateError(`Unsupported state field: ${field}`);
  return action;
}

function articleIds(body: Record<string, unknown>): string[] {
  if (Array.isArray(body.articleIds)) {
    return body.articleIds.filter((id): id is string => typeof id === 'string');
  }
  return typeof body.articleId === 'string' ? [body.articleId] : [];
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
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
      throw new Error(
        'idempotencyKey must be a string of at most 200 characters',
      );
    }
    const queuedAt =
      typeof body.queuedAt === 'number' && Number.isFinite(body.queuedAt)
        ? body.queuedAt
        : undefined;
    const action = actionFromBody(body);
    if (body.hideOnOpen !== undefined && typeof body.hideOnOpen !== 'boolean') {
      throw new ArticleStateError('hideOnOpen must be a boolean', 400);
    }
    if (
      body.feedbackArticleIds !== undefined &&
      (!Array.isArray(body.feedbackArticleIds) ||
        !body.feedbackArticleIds.every((id) => typeof id === 'string'))
    ) {
      throw new ArticleStateError(
        'feedbackArticleIds must be an array of strings',
        400,
      );
    }
    const feedbackArticleIds = body.feedbackArticleIds;
    const hideOnOpen = body.hideOnOpen;
    if (
      body.skipFeedback !== undefined &&
      typeof body.skipFeedback !== 'boolean'
    ) {
      throw new ArticleStateError('skipFeedback must be a boolean', 400);
    }
    const skipFeedback = body.skipFeedback;
    const rawSnoozedUntil =
      body.snoozed_until !== undefined ? body.snoozed_until : body.snoozedUntil;
    let snoozedUntil: number | undefined;
    if (action === 'snooze') {
      if (!isValidArticleSnoozeTimestamp(rawSnoozedUntil, Date.now())) {
        throw new ArticleStateError(
          'snoozed_until must be a future timestamp in milliseconds',
          400,
        );
      }
      snoozedUntil = rawSnoozedUntil;
    } else if (rawSnoozedUntil !== undefined && rawSnoozedUntil !== null) {
      throw new ArticleStateError(
        'snoozed_until is only valid with action "snooze"',
        400,
      );
    }
    const db = getDb();
    const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);
    const preSnapshot = captureStateSnapshot(db);
    const result = applyArticleState({
      articleIds: articleIds(body),
      action,
      visibleArticleIds: body.visibleArticleIds,
      ...(feedbackArticleIds !== undefined ? { feedbackArticleIds } : {}),
      idempotencyKey: typeof key === 'string' ? key : undefined,
      queuedAt,
      ...(action === 'open' && hideOnOpen !== undefined ? { hideOnOpen } : {}),
      ...(action === 'read' && skipFeedback !== undefined
        ? { skipFeedback }
        : {}),
      ...(action === 'snooze' && snoozedUntil !== undefined
        ? { snoozedUntil }
        : {}),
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
      error instanceof Error ? error.message : 'Invalid state change';
    const status =
      error instanceof ArticleStateError && error.status
        ? error.status
        : message === 'Article not found'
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
