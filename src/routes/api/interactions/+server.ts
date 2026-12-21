import type { RequestHandler } from './$types';
import {
  recordInteraction,
  saveReadingCheckpoint,
  type InteractionType,
} from '#lib/server/interactions.ts';
import * as articleState from '#lib/server/article-state.ts';
import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';
import {
  OFFLINE_PROTOCOL_HEADER,
  OFFLINE_PROTOCOL_VERSION,
} from '#lib/server/auth/csrf.ts';

function readServerStateWatermark(): number | undefined {
  return 'getServerStateWatermark' in articleState &&
    typeof articleState.getServerStateWatermark === 'function'
    ? articleState.getServerStateWatermark()
    : undefined;
}

function readStateSnapshot() {
  return 'captureStateSnapshot' in articleState &&
    typeof articleState.captureStateSnapshot === 'function'
    ? articleState.captureStateSnapshot()
    : undefined;
}

function readStateAnchorPresent(
  anchor: string | null | undefined,
): boolean | undefined {
  return 'verifyClientStateAnchor' in articleState &&
    typeof articleState.verifyClientStateAnchor === 'function'
    ? articleState.verifyClientStateAnchor(anchor)
    : undefined;
}

const MAX_VISIBLE_ARTICLE_IDS = 30;
const MAX_INTERACTION_ARTICLE_IDS = 500;
const MAX_ARTICLE_ID_LENGTH = 200;
const REACTION_TYPES = new Set<InteractionType>([
  'thumbs_up',
  'thumbs_down',
  'boost',
]);

function readVisibleArticleIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value.slice(0, MAX_VISIBLE_ARTICLE_IDS * 2)) {
    if (typeof candidate !== 'string') continue;
    const articleId = candidate.trim();
    if (
      !articleId ||
      articleId.length > MAX_ARTICLE_ID_LENGTH ||
      seen.has(articleId)
    ) {
      continue;
    }
    seen.add(articleId);
    ids.push(articleId);
    if (ids.length === MAX_VISIBLE_ARTICLE_IDS) break;
  }
  return ids;
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    const parsedBody: unknown = await request.json();
    if (
      !parsedBody ||
      typeof parsedBody !== 'object' ||
      Array.isArray(parsedBody)
    ) {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }
    body = parsedBody as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const rawArticleId = body.articleId;
  const type = body.type;
  const offlineKey = request.headers.get('x-offline-idempotency-key');
  const hasOfflineProtocol =
    Boolean(offlineKey) &&
    request.headers.get(OFFLINE_PROTOCOL_HEADER) === OFFLINE_PROTOCOL_VERSION;
  const validTypes: string[] = [
    'read',
    'unread',
    'hide',
    'save',
    'thumbs_up',
    'unthumbs_up',
    'thumbs_down',
    'boost',
    'unhide',
    'unsave',
    'open',
    'reading_checkpoint',
    ...(hasOfflineProtocol ? ['restore'] : []),
  ];

  if (
    typeof rawArticleId !== 'string' ||
    !rawArticleId.trim() ||
    rawArticleId.length > MAX_ARTICLE_ID_LENGTH ||
    typeof type !== 'string' ||
    !validTypes.includes(type as InteractionType)
  ) {
    return Response.json(
      { error: 'articleId and valid type are required' },
      { status: 400 },
    );
  }
  const articleId = rawArticleId.trim();

  let targetArticleIds: string[] = [articleId];
  if (body.articleIds !== undefined) {
    if (!Array.isArray(body.articleIds)) {
      return Response.json(
        { error: 'articleIds must be an array of article IDs' },
        { status: 400 },
      );
    }
    if (body.articleIds.length > MAX_INTERACTION_ARTICLE_IDS) {
      return Response.json(
        { error: 'articleIds exceeds maximum length' },
        { status: 400 },
      );
    }
    const extraIds: string[] = [];
    for (const candidate of body.articleIds) {
      if (typeof candidate !== 'string') {
        return Response.json(
          { error: 'articleIds must contain valid article IDs' },
          { status: 400 },
        );
      }
      const trimmed = candidate.trim();
      if (!trimmed || trimmed.length > MAX_ARTICLE_ID_LENGTH) {
        return Response.json(
          { error: 'articleIds must contain valid article IDs' },
          { status: 400 },
        );
      }
      extraIds.push(trimmed);
    }
    targetArticleIds = Array.from(new Set([articleId, ...extraIds]));
    if (targetArticleIds.length > MAX_INTERACTION_ARTICLE_IDS) {
      return Response.json(
        { error: 'articleIds exceeds maximum length' },
        { status: 400 },
      );
    }
  }

  if (type === 'reading_checkpoint') {
    if (
      typeof body.ratio !== 'number' ||
      !Number.isFinite(body.ratio) ||
      body.ratio < 0 ||
      body.ratio > 1
    ) {
      return Response.json(
        { error: 'ratio must be a number between 0 and 1' },
        { status: 400 },
      );
    }
    if (
      body.headingId !== undefined &&
      body.headingId !== null &&
      typeof body.headingId !== 'string'
    ) {
      return Response.json(
        { error: 'headingId must be a string or null' },
        { status: 400 },
      );
    }
    if (
      body.headingText !== undefined &&
      body.headingText !== null &&
      typeof body.headingText !== 'string'
    ) {
      return Response.json(
        { error: 'headingText must be a string or null' },
        { status: 400 },
      );
    }
    const rawCheckpointUpdatedAt =
      typeof body.updatedAt === 'number' &&
      Number.isFinite(body.updatedAt) &&
      body.updatedAt > 0
        ? body.updatedAt
        : typeof body.queuedAt === 'number' &&
            Number.isFinite(body.queuedAt) &&
            body.queuedAt > 0
          ? body.queuedAt
          : undefined;
    const outcome = saveReadingCheckpoint(articleId, {
      ratio: body.ratio,
      headingId: (body.headingId as string | null | undefined) ?? null,
      headingText: (body.headingText as string | null | undefined) ?? null,
      ...(rawCheckpointUpdatedAt !== undefined
        ? { updatedAt: rawCheckpointUpdatedAt }
        : {}),
    });
    if (outcome.status === 'not_found') {
      return Response.json({ error: 'Article not found' }, { status: 404 });
    }
    return Response.json({
      success: true,
      checkpoint: outcome.checkpoint,
    });
  }
  const visibleArticleIds = readVisibleArticleIds(body.visibleArticleIds);
  if (body.hideOnOpen !== undefined && typeof body.hideOnOpen !== 'boolean') {
    return Response.json(
      { error: 'hideOnOpen must be a boolean' },
      { status: 400 },
    );
  }
  if (
    body.feedbackArticleIds !== undefined &&
    (!Array.isArray(body.feedbackArticleIds) ||
      !body.feedbackArticleIds.every((id) => typeof id === 'string'))
  ) {
    return Response.json(
      { error: 'feedbackArticleIds must be an array of strings' },
      { status: 400 },
    );
  }
  const feedbackArticleIds = body.feedbackArticleIds;
  const hideOnOpen = body.hideOnOpen;
  const rawQueuedAt =
    typeof body.queuedAt === 'number'
      ? body.queuedAt
      : Number(request.headers.get('x-offline-queued-at') || NaN);
  const queuedAt =
    Number.isFinite(rawQueuedAt) && rawQueuedAt > 0 ? rawQueuedAt : undefined;

  const rawIdempotencyKey =
    request.headers.get('idempotency-key') ??
    request.headers.get('x-idempotency-key') ??
    (typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null);
  const onlineIdempotencyKey =
    typeof rawIdempotencyKey === 'string' &&
    rawIdempotencyKey.trim().length > 0 &&
    rawIdempotencyKey.trim().length <= 180
      ? `open:${rawIdempotencyKey.trim()}`
      : undefined;

  const actions: Partial<Record<string, ArticleStateAction>> = {
    read: 'read',
    unread: 'unread',
    save: 'save',
    unsave: 'unsave',
    hide: 'hide',
    unhide: 'unhide',
    thumbs_up: 'thumbs_up',
    unthumbs_up: 'unthumbs_up',
    thumbs_down: 'reject',
    boost: 'boost',
    restore: 'restore',
    open: 'open',
  };

  // The service worker replays mutations through this compatibility endpoint
  // so older clients and the installed PWA share one queue contract, and
  // idempotent/explicit-intent `open` requests route through the versioned
  // state API while legacy online `open` calls preserve recordInteraction
  // compatibility.
  if (
    (hasOfflineProtocol && offlineKey) ||
    (type === 'open' &&
      (Boolean(onlineIdempotencyKey) ||
        hideOnOpen !== undefined ||
        targetArticleIds.length > 1))
  ) {
    const action = actions[type as InteractionType];
    if (!action) {
      return Response.json(
        { error: 'Unsupported offline interaction' },
        { status: 400 },
      );
    }
    const resolvedIdempotencyKey =
      hasOfflineProtocol && offlineKey
        ? `offline:${offlineKey}`
        : onlineIdempotencyKey;
    const clientAnchor =
      request?.headers?.get('x-offline-state-anchor') ??
      (typeof body.stateHistoryAnchor === 'string'
        ? body.stateHistoryAnchor
        : undefined);
    const stateAnchorPresent = readStateAnchorPresent(clientAnchor);
    const preSnapshot = readStateSnapshot();
    try {
      const result = applyArticleState({
        articleIds: action === 'open' ? targetArticleIds : [articleId],
        action,
        ...(feedbackArticleIds !== undefined ? { feedbackArticleIds } : {}),
        ...(resolvedIdempotencyKey
          ? { idempotencyKey: resolvedIdempotencyKey }
          : {}),
        ...(hasOfflineProtocol && queuedAt !== undefined ? { queuedAt } : {}),
        ...(action === 'open' && hideOnOpen !== undefined
          ? { hideOnOpen }
          : {}),
        ...(REACTION_TYPES.has(type as InteractionType) &&
        visibleArticleIds.length
          ? { visibleArticleIds }
          : {}),
      });
      const postSnapshot = readStateSnapshot();
      const { previousServerStateAt, serverStateAt } = result;
      const after =
        result.changes?.find((change) => change.articleId === articleId)
          ?.after ?? result.changes?.[0]?.after;
      return Response.json({
        success: true,
        ...(action === 'open' && after
          ? { read: after.read, hidden: after.hidden }
          : {}),
        ...result,
        ...(previousServerStateAt !== undefined
          ? { previousServerStateAt }
          : {}),
        ...(serverStateAt !== undefined ? { serverStateAt } : {}),
        ...(preSnapshot
          ? {
              previousServerRevision: preSnapshot.revision,
              previousStateHistoryAnchor: preSnapshot.historyAnchor,
            }
          : {}),
        ...(postSnapshot
          ? {
              serverRevision: postSnapshot.revision,
              stateLineageId: postSnapshot.stateLineageId,
              stateHistoryAnchor: postSnapshot.historyAnchor,
            }
          : {}),
        ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
      });
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : 'State update failed';
      const errSnapshot = readStateSnapshot();
      const serverStateAt = readServerStateWatermark();
      const errAnchorPresent = readStateAnchorPresent(clientAnchor);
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
          ...(errAnchorPresent !== undefined
            ? { stateAnchorPresent: errAnchorPresent }
            : {}),
        },
        { status: caught instanceof ArticleStateError ? caught.status : 400 },
      );
    }
  }

  if (type === 'open') {
    const state =
      visibleArticleIds.length > 0
        ? recordInteraction(articleId, 'open', { visibleArticleIds })
        : recordInteraction(articleId, 'open');
    if (state) {
      return Response.json({
        success: true,
        read: state.read,
        hidden: state.hidden,
      });
    }
    return Response.json({ success: true });
  }

  const action = actions[type as InteractionType];
  if (!action) {
    return Response.json({ error: 'Unsupported interaction' }, { status: 400 });
  }
  try {
    const stateResult = applyArticleState({
      articleIds: [articleId],
      action,
      ...(feedbackArticleIds !== undefined ? { feedbackArticleIds } : {}),
      ...(visibleArticleIds.length ? { visibleArticleIds } : {}),
    });
    return Response.json({
      success: true,
      ...(stateResult.warning ? { warning: stateResult.warning } : {}),
    });
  } catch (caught) {
    const message =
      caught instanceof Error ? caught.message : 'State update failed';
    return Response.json(
      { error: message },
      { status: caught instanceof ArticleStateError ? caught.status : 400 },
    );
  }
};
