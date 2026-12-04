import type { RequestHandler } from './$types';
import {
  recordInteraction,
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

const MAX_VISIBLE_ARTICLE_IDS = 30;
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
  const visibleArticleIds = readVisibleArticleIds(body.visibleArticleIds);
  const rawQueuedAt =
    typeof body.queuedAt === 'number'
      ? body.queuedAt
      : Number(request.headers.get('x-offline-queued-at') || NaN);
  const queuedAt =
    Number.isFinite(rawQueuedAt) && rawQueuedAt > 0 ? rawQueuedAt : undefined;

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
  };

  // The service worker replays mutations through this compatibility endpoint
  // so older clients and the installed PWA share one queue contract. Route
  // all non-open state mutations through the versioned state API for unified,
  // idempotent behavior across online and offline callers.
  if (hasOfflineProtocol && offlineKey) {
    const action = actions[type as InteractionType];
    if (!action) {
      return Response.json(
        { error: 'Unsupported offline interaction' },
        { status: 400 },
      );
    }
    const previousServerStateAt = readServerStateWatermark();
    try {
      const result = applyArticleState({
        articleIds: [articleId],
        action,
        idempotencyKey: `offline:${offlineKey}`,
        ...(queuedAt !== undefined ? { queuedAt } : {}),
        ...(REACTION_TYPES.has(type as InteractionType) &&
        visibleArticleIds.length
          ? { visibleArticleIds }
          : {}),
      });
      const serverStateAt = readServerStateWatermark();
      return Response.json({
        success: true,
        ...result,
        ...(previousServerStateAt !== undefined
          ? { previousServerStateAt }
          : {}),
        ...(serverStateAt !== undefined ? { serverStateAt } : {}),
      });
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : 'State update failed';
      const serverStateAt = readServerStateWatermark();
      return Response.json(
        {
          error: message,
          ...(serverStateAt !== undefined ? { serverStateAt } : {}),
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
    applyArticleState({
      articleIds: [articleId],
      action,
      ...(visibleArticleIds.length ? { visibleArticleIds } : {}),
    });
    return Response.json({ success: true });
  } catch (caught) {
    const message =
      caught instanceof Error ? caught.message : 'State update failed';
    return Response.json(
      { error: message },
      { status: caught instanceof ArticleStateError ? caught.status : 400 },
    );
  }
};
