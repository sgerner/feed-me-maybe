import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { normalizeCategory } from '#lib/category.ts';
import { isValidArticleSnoozeTimestamp } from '#lib/article-snooze.ts';
import { settlePendingAiMetadataIfIneligibleForArticles } from '#lib/server/ai/eligibility.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  cancelQueuedBackgroundWorkForArticles,
  enqueueAiForEligibleArticles,
} from '#lib/server/feed/job-queue.ts';
import {
  batchUpdateInteractionMetadata,
  reconcileRejectionTraining,
} from '#lib/server/interaction-training.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { buildGlobalStreamFilter } from '#lib/server/ranking.ts';
import {
  refreshRankingAfterFeedback,
  refreshRankingAfterReversal,
} from '#lib/server/ranking-freshness.ts';
import {
  getActivelyHiddenArticleIds,
  getArticleHideReasonsMap,
  getExplicitlyHiddenArticleIds,
  hasExplicitHide,
  resolveAutoHideAttributionForArticles,
  restorePreferenceMemoryDeltasBatch,
  reversePreferenceMemoryDeltasBatch,
  updateHeuristicScores,
} from '#lib/server/preferences.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';
import {
  appendSearchFilterClauses,
  EMPTY_SEARCH_QUERY_MESSAGE,
  parseSearchQuery,
  SearchQueryError,
  type ParsedSearchQuery,
} from '#lib/server/search.ts';
import {
  bumpServerStateRevision,
  captureStateSnapshot,
  getServerStateRevision,
  verifyClientStateAnchor,
} from '#lib/server/state-revision.ts';
import {
  getGlobalAutoMarkReadDays,
  resolveEffectiveAutoMarkReadDays,
} from '#lib/server/settings.ts';
import { withScoreMutationContext } from '#lib/server/score-history.ts';
import { getUnreadableCredentialError } from '#lib/server/webhook-credentials.ts';
import * as webhooksMod from '#lib/server/webhooks.ts';
import type { WebhookEvent } from '#lib/server/webhooks.ts';
import { buildArticleWebhookPayloadsBatch } from '#lib/server/webhook-payload.ts';

export {
  captureStateSnapshot,
  getServerStateRevision,
  verifyClientStateAnchor,
};

export const ARTICLE_STATE_ACTIONS = [
  'read',
  'unread',
  'save',
  'unsave',
  'hide',
  'unhide',
  'reject',
  'unreject',
  'restore',
  'thumbs_up',
  'unthumbs_up',
  'boost',
  'open',
  'snooze',
  'unsnooze',
] as const;

export type ArticleStateAction = (typeof ARTICLE_STATE_ACTIONS)[number];
export type ArticleStatePatch = Partial<
  Pick<ArticleState, 'read' | 'saved' | 'hidden' | 'rejected'>
>;
type HistoryAction = ArticleStateAction | 'state_change';

export type ArticleState = {
  read: boolean;
  readAt: number | null;
  saved: boolean;
  savedAt: number | null;
  hidden: boolean;
  hiddenAt: number | null;
  thumbsUp: boolean;
  boosted: boolean;
  thumbsDown: boolean;
  rejected: boolean;
  rejectedAt: number | null;
  clearedAt?: number | null;
  snoozedUntil?: number | null;
  stateVersion: number;
};

export type StateChange = {
  articleId: string;
  action: HistoryAction;
  changed: boolean;
  before: ArticleState;
  after: ArticleState;
  operationId: string;
  idempotencyKey: string;
  createdAt: number;
  undoneAt: number | null;
};

export type StateMutationResult = {
  operationId: string;
  idempotencyKey: string;
  idempotent: boolean;
  serverRevision: number;
  previousServerStateAt: number;
  serverStateAt: number;
  changes: StateChange[];
  warning?: string;
};

export type UndoResult = {
  operationId: string;
  idempotencyKey: string;
  alreadyUndone: boolean;
  previousServerStateAt: number;
  serverStateAt: number;
  previousServerRevision: number;
  serverRevision: number;
  stateLineageId: string;
  previousStateHistoryAnchor: string | null;
  stateHistoryAnchor: string | null;
  stateAnchorPresent?: boolean;
  restoredArticleIds: string[];
  conflicts: string[];
};

export class ArticleStateError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ArticleStateError';
    this.status = status;
  }
}

type RawArticleState = {
  id: string;
  read: number;
  read_at: number | null;
  saved: number;
  saved_at: number | null;
  hidden: number;
  hidden_at: number | null;
  thumbs_up: number;
  boosted: number;
  thumbs_down: number;
  rejected: number;
  rejected_at: number | null;
  cleared_at?: number | null;
  snoozed_until?: number | null;
  state_version: number;
};

type HistoryRow = {
  id: string;
  operation_id: string;
  idempotency_key: string;
  article_id: string;
  action: HistoryAction;
  before_state: string;
  after_state: string;
  created_at: number;
  undone_at: number | null;
};

type InteractionFeedbackRow = {
  id: string;
  article_id: string;
  interaction_type: string;
  timestamp: number;
  metadata: string | null;
  op_id: string;
  is_auto: number;
  hide_reason?: string;
};

const SELECT_IN_CHUNK_SIZE = 500;
const UPDATE_IN_CHUNK_SIZE = 400;
const HISTORY_INSERT_CHUNK_SIZE = 100;
const INTERACTION_INSERT_CHUNK_SIZE = 150;
const ARTICLE_UPDATE_CHUNK_SIZE = 60;
const ALLOWED_WEBHOOK_EVENTS = new Set([
  'article.saved',
  'article.read',
  'article.thumbs_up',
  'article.manual_save',
  'article.ingested',
]);

function interactionMetadata(
  operationId: string,
  idempotencyKey: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    operation_id: operationId,
    idempotency_key: idempotencyKey,
    ...extra,
  });
}

function parseInteractionMetadata(
  value: string | null,
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

type ReversibleAction =
  'hide' | 'reject' | 'save' | 'read' | 'open' | 'thumbs_up' | 'boost';

function interactionTypeForAction(action: ReversibleAction): string {
  return action === 'reject' ? 'thumbs_down' : action;
}

function actionChangedState(
  action: ReversibleAction,
  before: ArticleState,
  after: ArticleState,
): boolean {
  switch (action) {
    case 'hide':
      return (
        (!before.hidden && after.hidden) ||
        (before.hidden && after.hidden && before.hiddenAt !== after.hiddenAt)
      );
    case 'reject':
      return !before.rejected && after.rejected;
    case 'save':
      return !before.saved && after.saved;
    case 'read':
    case 'open':
      return (
        (!before.read && after.read) ||
        ((before.clearedAt ?? null) !== null &&
          (after.clearedAt ?? null) === null &&
          after.read)
      );
    case 'thumbs_up':
      return (
        (!before.thumbsUp && after.thumbsUp) ||
        (before.hidden && !after.hidden) ||
        (before.rejected && !after.rejected)
      );
    case 'boost':
      return (
        (!before.boosted && after.boosted) ||
        (!before.thumbsUp && after.thumbsUp) ||
        (before.hidden && !after.hidden) ||
        (before.rejected && !after.rejected)
      );
  }
}

function batchMarkOpenAutoHideUndone(
  articleIds: string[],
  undoOperationId: string,
  now: number,
): void {
  if (!articleIds.length) return;
  const db = getDb();
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  for (
    let offset = 0;
    offset < articleIds.length;
    offset += UPDATE_IN_CHUNK_SIZE
  ) {
    const chunk = articleIds.slice(offset, offset + UPDATE_IN_CHUNK_SIZE);
    db.prepare(
      `UPDATE user_interactions
       SET metadata = json_set(${safeMeta}, '$.undone_at', ?, '$.undo_operation_id', ?)
       WHERE article_id IN (${chunk.map(() => '?').join(', ')})
         AND interaction_type = 'hide'
         AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
         AND COALESCE(json_extract(${safeMeta}, '$.reason'), '') NOT IN ('preference_model', 'filter_rule')
         AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0`,
    ).run(now, undoOperationId, ...chunk);
  }
}

function actionsSupersededByAction(
  action: ArticleStateAction,
  before: ArticleState,
): ReversibleAction[] {
  const actions: ReversibleAction[] = [];
  if (action === 'unhide' || action === 'unreject' || action === 'restore') {
    if (before.hidden) actions.push('hide');
    if (before.rejected || before.thumbsDown) actions.push('reject');
  } else if (action === 'unsave' && before.saved) {
    actions.push('save');
  } else if (action === 'unread') {
    actions.push('read', 'open');
  } else if (action === 'unthumbs_up' && (before.thumbsUp || before.boosted)) {
    actions.push('thumbs_up', 'boost');
  } else if (action === 'thumbs_up' && (before.rejected || before.thumbsDown)) {
    actions.push('reject');
  } else if (action === 'boost') {
    if (before.rejected || before.thumbsDown) actions.push('reject');
    if (before.hidden) actions.push('hide');
    if (before.thumbsUp || before.boosted) actions.push('thumbs_up', 'boost');
  } else if (action === 'reject' && (before.thumbsUp || before.boosted)) {
    actions.push('thumbs_up', 'boost');
  }
  return [...new Set(actions)];
}

function batchMarkInteractionsUndone(
  items: Array<{ id: string; metadata: Record<string, unknown> }>,
  undoOperationId: string,
  now: number,
): void {
  if (!items.length) return;
  const updates = items.map((item) => ({
    id: item.id,
    metadata: JSON.stringify({
      ...item.metadata,
      undone_at: now,
      undo_operation_id: undoOperationId,
    }),
  }));
  batchUpdateInteractionMetadata(updates);
}

function reverseSupersededInteractionsBatch(
  supersededByArticle: Map<string, ReversibleAction[]>,
  undoOperationId: string,
  now: number,
): {
  undoneOperations: Map<string, string[]>;
  reversedFeatures: Set<string>;
} {
  const undoneOperations = new Map<string, string[]>();
  const reversedFeatures = new Set<string>();
  if (supersededByArticle.size === 0) {
    return { undoneOperations, reversedFeatures };
  }

  const targetArticleIds = [...supersededByArticle.keys()];
  const allActions = [
    ...new Set([...supersededByArticle.values()].flat()),
  ] as ReversibleAction[];
  if (!allActions.length) {
    return { undoneOperations, reversedFeatures };
  }

  const db = getDb();
  const historyRowsByKey = new Map<
    string,
    Array<{
      operation_id: string;
      before_state: string;
      after_state: string;
    }>
  >();
  const actionPlaceholders = allActions.map(() => '?').join(', ');
  for (
    let offset = 0;
    offset < targetArticleIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = targetArticleIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT article_id, action, operation_id, before_state, after_state
         FROM article_state_history
         WHERE article_id IN (${chunk.map(() => '?').join(', ')})
           AND action IN (${actionPlaceholders})
           AND undone_at IS NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...chunk, ...allActions) as Array<{
      article_id: string;
      action: ReversibleAction;
      operation_id: string;
      before_state: string;
      after_state: string;
    }>;
    for (const row of rows) {
      const key = `${row.article_id}\0${row.action}`;
      const list = historyRowsByKey.get(key);
      if (list) list.push(row);
      else historyRowsByKey.set(key, [row]);
    }
  }

  const interactionsByArticle = new Map<string, InteractionFeedbackRow[]>();
  const activeScopedTypes = new Set<string>();
  for (
    let offset = 0;
    offset < targetArticleIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = targetArticleIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, article_id, interaction_type, timestamp, metadata,
                COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.operation_id'), '') AS op_id,
                COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) AS is_auto,
                COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.reason'), '') AS hide_reason
         FROM user_interactions
         WHERE article_id IN (${chunk.map(() => '?').join(', ')})
           AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0
         ORDER BY rowid ASC`,
      )
      .all(...chunk) as InteractionFeedbackRow[];
    for (const row of rows) {
      const list = interactionsByArticle.get(row.article_id);
      if (list) list.push(row);
      else interactionsByArticle.set(row.article_id, [row]);
      if (row.op_id) {
        activeScopedTypes.add(
          `${row.article_id}\0${row.op_id}\0${row.interaction_type}`,
        );
      }
    }
  }

  const eventsToReverse: InteractionFeedbackRow[] = [];
  const markedInteractionIds = new Set<string>();

  for (const [articleId, superseded] of supersededByArticle) {
    const undoOperationIds: string[] = [];
    const seenOps = new Set<string>();
    for (const priorAction of superseded) {
      const candidates =
        historyRowsByKey.get(`${articleId}\0${priorAction}`) || [];
      const interactionType = interactionTypeForAction(priorAction);
      for (const candidate of candidates) {
        const before = parseState(candidate.before_state);
        const after = parseState(candidate.after_state);
        if (!actionChangedState(priorAction, before, after)) continue;
        if (
          activeScopedTypes.has(
            `${articleId}\0${candidate.operation_id}\0${interactionType}`,
          )
        ) {
          if (!seenOps.has(candidate.operation_id)) {
            seenOps.add(candidate.operation_id);
            undoOperationIds.push(candidate.operation_id);
          }
          break;
        }
      }
    }

    if (undoOperationIds.length > 0) {
      undoneOperations.set(articleId, undoOperationIds);
    }

    const articleEvents = interactionsByArticle.get(articleId) || [];
    for (const priorOperationId of undoOperationIds) {
      for (const event of articleEvents) {
        if (
          event.op_id === priorOperationId &&
          !markedInteractionIds.has(event.id)
        ) {
          markedInteractionIds.add(event.id);
          eventsToReverse.push(event);
        }
      }
    }

    const unscopedTypes = new Set(
      superseded.map((action) => interactionTypeForAction(action)),
    );
    for (const event of articleEvents) {
      const isRetractableModelHide =
        event.interaction_type === 'hide' &&
        (event.hide_reason === 'preference_model' ||
          event.hide_reason === 'filter_rule');
      if (
        !markedInteractionIds.has(event.id) &&
        event.op_id === '' &&
        (Number(event.is_auto) === 0 || isRetractableModelHide) &&
        unscopedTypes.has(event.interaction_type)
      ) {
        markedInteractionIds.add(event.id);
        eventsToReverse.push(event);
      }
    }
  }

  if (eventsToReverse.length > 0) {
    const parsedMetadataByEvent = eventsToReverse.map((event) =>
      parseInteractionMetadata(event.metadata),
    );
    const deltaEvents = eventsToReverse.map((event, index) => ({
      deltas: parsedMetadataByEvent[index].preference_suppressed
        ? undefined
        : parsedMetadataByEvent[index].preference_deltas,
      timestamp: Number(event.timestamp),
    }));
    for (const key of reversePreferenceMemoryDeltasBatch(deltaEvents)) {
      reversedFeatures.add(key);
    }
    batchMarkInteractionsUndone(
      eventsToReverse.map((event, index) => ({
        id: event.id,
        metadata: parsedMetadataByEvent[index],
      })),
      undoOperationId,
      now,
    );
    const withdrawn = eventsToReverse
      .filter((event) => event.interaction_type === 'thumbs_down')
      .map((event) => event.article_id);
    for (const key of reconcileRejectionTraining(withdrawn)) {
      reversedFeatures.add(key);
    }
  }

  return { undoneOperations, reversedFeatures };
}

function toState(row: RawArticleState): ArticleState {
  return {
    read: Boolean(row.read),
    readAt: row.read_at === null ? null : Number(row.read_at),
    saved: Boolean(row.saved),
    savedAt: row.saved_at === null ? null : Number(row.saved_at),
    hidden: Boolean(row.hidden),
    hiddenAt: row.hidden_at === null ? null : Number(row.hidden_at),
    thumbsUp: Boolean(row.thumbs_up),
    boosted: Boolean(row.boosted),
    thumbsDown: Boolean(row.thumbs_down),
    rejected: Boolean(row.rejected) || Boolean(row.thumbs_down),
    rejectedAt: row.rejected_at === null ? null : Number(row.rejected_at),
    clearedAt: row.cleared_at == null ? null : Number(row.cleared_at),
    snoozedUntil: row.snoozed_until == null ? null : Number(row.snoozed_until),
    stateVersion: Number(row.state_version || 0),
  };
}

function getStatesMap(
  articleIds: string[],
  db: Database.Database = getDb(),
): Map<string, ArticleState> {
  const result = new Map<string, ArticleState>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `
        SELECT id, read, read_at, saved, saved_at, hidden, hidden_at,
               thumbs_up, boosted, thumbs_down, rejected, rejected_at,
               cleared_at, snoozed_until, state_version
        FROM articles WHERE id IN (${chunk.map(() => '?').join(', ')})
      `,
      )
      .all(...chunk) as RawArticleState[];
    for (const row of rows) {
      result.set(row.id, toState(row));
    }
  }
  return result;
}

function getState(articleId: string): ArticleState {
  const db = getDb();
  const row = db
    .prepare(
      `
      SELECT id, read, read_at, saved, saved_at, hidden, hidden_at,
             thumbs_up, boosted, thumbs_down, rejected, rejected_at,
             cleared_at, snoozed_until, state_version
      FROM articles WHERE id = ?
    `,
    )
    .get(articleId) as RawArticleState | undefined;
  if (!row) throw new ArticleStateError('Article not found', 404);
  return toState(row);
}

export function getArticleState(articleId: string): ArticleState | null {
  try {
    return getState(articleId);
  } catch (error: unknown) {
    if (error instanceof ArticleStateError && error.status === 404) return null;
    throw error;
  }
}

function sameState(a: ArticleState, b: ArticleState): boolean {
  return (
    a.read === b.read &&
    a.readAt === b.readAt &&
    a.saved === b.saved &&
    a.savedAt === b.savedAt &&
    a.hidden === b.hidden &&
    a.hiddenAt === b.hiddenAt &&
    a.thumbsUp === b.thumbsUp &&
    a.boosted === b.boosted &&
    a.thumbsDown === b.thumbsDown &&
    a.rejected === b.rejected &&
    a.rejectedAt === b.rejectedAt &&
    (a.clearedAt ?? null) === (b.clearedAt ?? null) &&
    (a.snoozedUntil ?? null) === (b.snoozedUntil ?? null)
  );
}

function sameNonHiddenState(a: ArticleState, b: ArticleState): boolean {
  return (
    a.read === b.read &&
    a.readAt === b.readAt &&
    a.saved === b.saved &&
    a.savedAt === b.savedAt &&
    a.thumbsUp === b.thumbsUp &&
    a.boosted === b.boosted &&
    a.thumbsDown === b.thumbsDown &&
    a.rejected === b.rejected &&
    a.rejectedAt === b.rejectedAt &&
    (a.snoozedUntil ?? null) === (b.snoozedUntil ?? null)
  );
}

function stateAfterAction(
  before: ArticleState,
  action: HistoryAction,
  now: number,
  patch: ArticleStatePatch = {},
  options: {
    hideOnOpen?: boolean;
    keepHiddenOnThumbsUp?: boolean;
    snoozedUntil?: number | null;
  } = {},
): ArticleState {
  const after = { ...before };
  switch (action) {
    case 'open':
      if ((before.clearedAt ?? null) !== null) {
        if (before.rejected || before.thumbsDown) {
          break;
        }
        after.clearedAt = null;
        after.read = true;
        after.readAt = now;
        if (options.hideOnOpen && !before.saved) {
          after.hidden = true;
          after.hiddenAt = now;
        } else {
          after.hidden = false;
          after.hiddenAt = null;
        }
        break;
      }
      if (
        before.read ||
        before.hidden ||
        before.rejected ||
        before.thumbsDown
      ) {
        break;
      }
      after.read = true;
      after.readAt ??= now;
      if (options.hideOnOpen && !before.saved && !before.hidden) {
        after.hidden = true;
        after.hiddenAt ??= now;
      }
      break;
    case 'read':
      after.read = true;
      if ((before.clearedAt ?? null) !== null) {
        after.clearedAt = null;
        after.readAt = now;
        if (!before.rejected && !before.thumbsDown) {
          after.hidden = false;
          after.hiddenAt = null;
        }
      } else {
        after.readAt ??= now;
      }
      break;
    case 'unread':
      after.read = false;
      after.readAt = null;
      break;
    case 'save':
      after.saved = true;
      after.savedAt ??= now;
      if ((before.clearedAt ?? null) !== null) {
        after.clearedAt = null;
      }
      break;
    case 'unsave':
      after.saved = false;
      after.savedAt = null;
      break;
    case 'hide':
      after.hidden = true;
      after.hiddenAt ??= now;
      break;
    case 'unhide':
      after.hidden = false;
      after.hiddenAt = null;
      after.thumbsDown = false;
      after.rejected = false;
      after.rejectedAt = null;
      break;
    case 'reject':
      after.thumbsUp = false;
      after.boosted = false;
      after.thumbsDown = true;
      after.rejected = true;
      after.rejectedAt ??= now;
      after.hidden = true;
      after.hiddenAt ??= now;
      break;
    case 'unreject':
      after.thumbsDown = false;
      after.rejected = false;
      after.rejectedAt = null;
      after.hidden = false;
      after.hiddenAt = null;
      break;
    case 'restore':
      after.hidden = false;
      after.hiddenAt = null;
      after.thumbsDown = false;
      after.rejected = false;
      after.rejectedAt = null;
      break;
    case 'thumbs_up':
      if (before.rejected || before.thumbsDown) {
        after.boosted = false;
      }
      after.thumbsUp = true;
      after.thumbsDown = false;
      after.rejected = false;
      after.rejectedAt = null;
      if (!options.keepHiddenOnThumbsUp) {
        after.hidden = false;
        after.hiddenAt = null;
      }
      break;
    case 'unthumbs_up':
      after.thumbsUp = false;
      after.boosted = false;
      break;
    case 'boost':
      after.thumbsUp = true;
      after.boosted = true;
      after.thumbsDown = false;
      after.rejected = false;
      after.rejectedAt = null;
      after.hidden = false;
      after.hiddenAt = null;
      break;
    case 'snooze':
      after.snoozedUntil = options.snoozedUntil ?? null;
      break;
    case 'unsnooze':
      after.snoozedUntil = null;
      break;
    case 'state_change':
      if (patch.read !== undefined) {
        after.read = patch.read;
        after.readAt = patch.read ? (after.readAt ?? now) : null;
      }
      if (patch.saved !== undefined) {
        after.saved = patch.saved;
        after.savedAt = patch.saved ? (after.savedAt ?? now) : null;
      }
      if (patch.hidden !== undefined) {
        after.hidden = patch.hidden;
        after.hiddenAt = patch.hidden ? (after.hiddenAt ?? now) : null;
      }
      if (patch.rejected !== undefined) {
        after.rejected = patch.rejected;
        after.thumbsDown = patch.rejected;
        after.rejectedAt = patch.rejected ? (after.rejectedAt ?? now) : null;
        if (patch.rejected) {
          after.thumbsUp = false;
          after.boosted = false;
        }
      }
      break;
  }
  return after;
}

function parseState(value: string): ArticleState {
  try {
    const parsed = JSON.parse(value) as Partial<ArticleState>;
    if (
      typeof parsed.read !== 'boolean' ||
      typeof parsed.saved !== 'boolean' ||
      typeof parsed.hidden !== 'boolean' ||
      typeof parsed.thumbsUp !== 'boolean' ||
      (parsed.boosted !== undefined && typeof parsed.boosted !== 'boolean') ||
      typeof parsed.thumbsDown !== 'boolean' ||
      typeof parsed.rejected !== 'boolean' ||
      typeof parsed.stateVersion !== 'number'
    ) {
      throw new Error('invalid state');
    }
    return {
      read: parsed.read,
      readAt: parsed.readAt ?? null,
      saved: parsed.saved,
      savedAt: parsed.savedAt ?? null,
      hidden: parsed.hidden,
      hiddenAt: parsed.hiddenAt ?? null,
      thumbsUp: parsed.thumbsUp,
      boosted: parsed.boosted ?? false,
      thumbsDown: parsed.thumbsDown,
      rejected: parsed.rejected,
      rejectedAt: parsed.rejectedAt ?? null,
      clearedAt: parsed.clearedAt == null ? null : Number(parsed.clearedAt),
      snoozedUntil:
        parsed.snoozedUntil == null ? null : Number(parsed.snoozedUntil),
      stateVersion: parsed.stateVersion,
    };
  } catch {
    throw new ArticleStateError('Corrupt article state history', 500);
  }
}

function normalizeArticleIds(articleIds: string[]): string[] {
  const unique = [
    ...new Set(articleIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (unique.length === 0) {
    throw new ArticleStateError('At least one articleId is required');
  }
  if (unique.length > 500) {
    throw new ArticleStateError(
      'A state operation can contain at most 500 articles',
    );
  }
  if (unique.some((id) => id.length > 200)) {
    throw new ArticleStateError('Invalid articleId');
  }
  return unique;
}

function normalizeIdempotencyKey(value: string | undefined): string {
  const key = value?.trim() || crypto.randomUUID();
  if (key.length < 1 || key.length > 200) {
    throw new ArticleStateError(
      'Idempotency key must be between 1 and 200 characters',
    );
  }
  return key;
}

function mapHistoryRow(row: HistoryRow): StateChange {
  const before = parseState(row.before_state);
  const after = parseState(row.after_state);
  return {
    articleId: row.article_id,
    action: row.action,
    changed: !sameState(before, after),
    before,
    after,
    operationId: row.operation_id,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    undoneAt: row.undone_at,
  };
}

function idempotencyKeyCandidates(
  idempotencyKey: string,
  action: HistoryAction,
): string[] {
  const raw = idempotencyKey.startsWith('offline:')
    ? idempotencyKey.slice('offline:'.length)
    : action === 'open' && idempotencyKey.startsWith('open:')
      ? idempotencyKey.slice('open:'.length)
      : idempotencyKey;
  if (!raw) return [idempotencyKey];
  if (action === 'open') {
    return [...new Set([idempotencyKey, `open:${raw}`, `offline:${raw}`, raw])];
  }
  return [...new Set([idempotencyKey, `offline:${raw}`, raw])];
}

function existingMutation(
  idempotencyKey: string,
  action: HistoryAction,
  articleIds: readonly string[],
): StateMutationResult | null {
  const db = getDb();
  const candidates = idempotencyKeyCandidates(idempotencyKey, action);
  const rows = db
    .prepare(
      `SELECT id, operation_id, idempotency_key, article_id, action,
              before_state, after_state, created_at, undone_at
       FROM article_state_history
       WHERE idempotency_key IN (${candidates.map(() => '?').join(', ')})
       ORDER BY created_at ASC, id ASC`,
    )
    .all(...candidates) as HistoryRow[];
  if (rows.length === 0) return null;

  const requestedArticleIds = new Set(articleIds);
  const coversAllRequested = (matchedRows: readonly HistoryRow[]): boolean => {
    if (matchedRows.length === 0) return false;
    const matchedArticleIds = new Set(matchedRows.map((row) => row.article_id));
    return articleIds.every((articleId) => matchedArticleIds.has(articleId));
  };

  const exactRows = rows.filter(
    (row) => row.idempotency_key === idempotencyKey,
  );
  if (exactRows.length > 0) {
    if (exactRows.some((row) => row.action !== action)) {
      throw new ArticleStateError(
        'Idempotency key was already used for a different state action',
        409,
      );
    }
    const scopedExactRows = exactRows.filter((row) =>
      requestedArticleIds.has(row.article_id),
    );
    if (coversAllRequested(scopedExactRows)) {
      const serverStateAt = getServerStateWatermark();
      return {
        operationId: scopedExactRows[0].operation_id,
        idempotencyKey,
        idempotent: true,
        serverRevision: getServerStateRevision(db),
        previousServerStateAt: serverStateAt,
        serverStateAt,
        changes: scopedExactRows.map(mapHistoryRow),
      };
    }
  }

  for (const candidate of candidates) {
    if (candidate === idempotencyKey) continue;
    const aliasRows = rows.filter(
      (row) =>
        row.idempotency_key === candidate &&
        row.action === action &&
        requestedArticleIds.has(row.article_id),
    );
    if (!coversAllRequested(aliasRows)) continue;
    const serverStateAt = getServerStateWatermark();
    return {
      operationId: aliasRows[0].operation_id,
      idempotencyKey,
      idempotent: true,
      serverRevision: getServerStateRevision(db),
      previousServerStateAt: serverStateAt,
      serverStateAt,
      changes: aliasRows.map(mapHistoryRow),
    };
  }
  return null;
}

type ArticleStateMutationInput = {
  articleIds: string[];
  action: ArticleStateAction;
  idempotencyKey?: string;
  visibleArticleIds?: unknown;
  feedbackArticleIds?: string[];
  queuedAt?: number;
  expectedStateVersion?: number;
  hideOnOpen?: boolean;
  skipFeedback?: boolean;
  snoozedUntil?: number | null;
};

type ArticleStateDomain =
  'read' | 'save' | 'hide' | 'thumbs_up' | 'reject' | 'snooze';

const DOMAIN_INTERACTION_TYPES: Record<ArticleStateDomain, readonly string[]> =
  {
    read: ['read', 'unread'],
    save: ['save', 'unsave'],
    hide: ['hide', 'unhide', 'unreject', 'restore', 'thumbs_down', 'boost'],
    thumbs_up: ['thumbs_up', 'unthumbs_up', 'boost', 'thumbs_down'],
    reject: ['thumbs_down', 'unreject', 'unhide', 'restore', 'boost'],
    snooze: ['snooze', 'unsnooze'],
  };

function domainsForAction(
  action: HistoryAction,
  patch: ArticleStatePatch = {},
  options: { hideOnOpen?: boolean; includePassiveOpen?: boolean } = {},
): Set<ArticleStateDomain> {
  switch (action) {
    case 'open':
      if (!options.includePassiveOpen) {
        return new Set();
      }
      return options.hideOnOpen ? new Set(['read', 'hide']) : new Set(['read']);
    case 'read':
    case 'unread':
      return new Set(['read']);
    case 'save':
    case 'unsave':
      return new Set(['save']);
    case 'hide':
      return new Set(['hide']);
    case 'unhide':
    case 'unreject':
    case 'restore':
      return new Set(['hide', 'reject']);
    case 'thumbs_up':
    case 'unthumbs_up':
      return new Set(['thumbs_up']);
    case 'reject':
    case 'boost':
      return new Set(['hide', 'thumbs_up', 'reject']);
    case 'snooze':
    case 'unsnooze':
      return new Set(['snooze']);
    case 'state_change': {
      const domains = new Set<ArticleStateDomain>();
      if (patch.read !== undefined) domains.add('read');
      if (patch.saved !== undefined) domains.add('save');
      if (patch.hidden !== undefined) domains.add('hide');
      if (patch.rejected !== undefined) {
        domains.add('reject');
        domains.add('thumbs_up');
      }
      return domains;
    }
  }
}

function domainsForHistoryRow(row: {
  action: HistoryAction;
  before_state: string;
  after_state: string;
}): Set<ArticleStateDomain> {
  if (row.action !== 'state_change') {
    return domainsForAction(row.action);
  }
  const domains = new Set<ArticleStateDomain>();
  try {
    const before = parseState(row.before_state);
    const after = parseState(row.after_state);
    if (before.read !== after.read) domains.add('read');
    if (before.saved !== after.saved) domains.add('save');
    if (before.hidden !== after.hidden) domains.add('hide');
    if (
      before.thumbsUp !== after.thumbsUp ||
      before.boosted !== after.boosted
    ) {
      domains.add('thumbs_up');
    }
    if (
      before.rejected !== after.rejected ||
      before.thumbsDown !== after.thumbsDown
    ) {
      domains.add('reject');
      domains.add('thumbs_up');
    }
  } catch {
    // Ignore unparseable legacy state_change rows when computing domain overlaps.
  }
  return domains;
}

function latestServerStateMutationMap(
  articleIds: string[],
  action: HistoryAction,
  patch: ArticleStatePatch = {},
  options: { hideOnOpen?: boolean } = {},
): Map<string, number> {
  const latestById = new Map<string, number>();
  const targetDomains = domainsForAction(action, patch, {
    hideOnOpen: options.hideOnOpen,
    includePassiveOpen: true,
  });
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (targetDomains.size === 0 || !uniqueIds.length) return latestById;

  const matchingHistoryActions = ARTICLE_STATE_ACTIONS.filter((candidate) => {
    for (const domain of domainsForAction(candidate)) {
      if (targetDomains.has(domain)) return true;
    }
    return false;
  });
  const actionPlaceholders = matchingHistoryActions.map(() => '?').join(', ');
  const interactionTypes = [
    ...new Set(
      [...targetDomains].flatMap((domain) => DOMAIN_INTERACTION_TYPES[domain]),
    ),
  ];
  const interactionPlaceholders = interactionTypes.map(() => '?').join(', ');
  const db = getDb();

  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');

    if (matchingHistoryActions.length > 0) {
      const historyRows = db
        .prepare(
          `SELECT article_id,
                  MAX(
                    MAX(
                      CASE WHEN idempotency_key NOT LIKE 'offline:%' THEN created_at ELSE 0 END,
                      COALESCE(undone_at, 0)
                    )
                  ) AS latest
           FROM article_state_history
           WHERE article_id IN (${placeholders})
             AND action IN (${actionPlaceholders})
           GROUP BY article_id`,
        )
        .all(...chunk, ...matchingHistoryActions) as Array<{
        article_id: string;
        latest: number | null;
      }>;
      for (const row of historyRows) {
        latestById.set(
          row.article_id,
          Math.max(
            latestById.get(row.article_id) || 0,
            Number(row.latest || 0),
          ),
        );
      }
    }

    const stateChangeRows = db
      .prepare(
        `SELECT article_id, idempotency_key, action, before_state, after_state, created_at, undone_at
         FROM article_state_history
         WHERE article_id IN (${placeholders})
           AND action = 'state_change'`,
      )
      .all(...chunk) as Array<{
      article_id: string;
      idempotency_key: string;
      action: HistoryAction;
      before_state: string;
      after_state: string;
      created_at: number;
      undone_at: number | null;
    }>;
    for (const row of stateChangeRows) {
      const rowDomains = domainsForHistoryRow(row);
      let overlaps = false;
      for (const domain of rowDomains) {
        if (targetDomains.has(domain)) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) continue;
      const createdTimestamp = row.idempotency_key.startsWith('offline:')
        ? 0
        : Number(row.created_at || 0);
      const undoneTimestamp = Number(row.undone_at || 0);
      latestById.set(
        row.article_id,
        Math.max(
          latestById.get(row.article_id) || 0,
          createdTimestamp,
          undoneTimestamp,
        ),
      );
    }

    if (interactionTypes.length > 0) {
      const interactionRows = db
        .prepare(
          `SELECT article_id,
                  MAX(
                    COALESCE(
                      json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.queued_at'),
                      timestamp
                    )
                  ) AS latest
           FROM user_interactions
           WHERE article_id IN (${placeholders})
             AND interaction_type IN (${interactionPlaceholders})
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 0
           GROUP BY article_id`,
        )
        .all(...chunk, ...interactionTypes) as Array<{
        article_id: string;
        latest: number | null;
      }>;
      for (const row of interactionRows) {
        latestById.set(
          row.article_id,
          Math.max(
            latestById.get(row.article_id) || 0,
            Number(row.latest || 0),
          ),
        );
      }
    }

    if (
      action !== 'open' &&
      action !== 'read' &&
      action !== 'save' &&
      (targetDomains.has('read') ||
        targetDomains.has('hide') ||
        targetDomains.has('save'))
    ) {
      const clearedRows = db
        .prepare(
          `SELECT id AS article_id, COALESCE(cleared_at, 0) AS latest
           FROM articles
           WHERE id IN (${placeholders})
             AND cleared_at IS NOT NULL`,
        )
        .all(...chunk) as Array<{ article_id: string; latest: number | null }>;
      for (const row of clearedRows) {
        latestById.set(
          row.article_id,
          Math.max(
            latestById.get(row.article_id) || 0,
            Number(row.latest || 0),
          ),
        );
      }
    }
  }

  return latestById;
}

const HISTORY_WATERMARK_EXPR =
  'CASE WHEN (CASE WHEN undone_at IS NOT NULL THEN undone_at ELSE 0 END) > (CASE WHEN created_at IS NOT NULL THEN created_at ELSE 0 END) THEN (CASE WHEN undone_at IS NOT NULL THEN undone_at ELSE 0 END) ELSE (CASE WHEN created_at IS NOT NULL THEN created_at ELSE 0 END) END';

const MANUAL_INTERACTION_WATERMARK_PREDICATE =
  "CASE WHEN json_valid(metadata) = 1 AND (metadata ->> '$.auto') IS NOT NULL THEN (metadata ->> '$.auto') ELSE 0 END = 0";

const ARTICLE_SAVED_WATERMARK_TS =
  '(CASE WHEN saved_at IS NOT NULL THEN saved_at ELSE 0 END)';
const ARTICLE_SAVED_FALLBACK_WATERMARK_TS =
  '(CASE WHEN saved = 1 THEN CASE WHEN saved_at IS NOT NULL THEN saved_at WHEN created_at IS NOT NULL THEN created_at WHEN fetched_at IS NOT NULL THEN fetched_at ELSE 0 END ELSE 0 END)';
const ARTICLE_REJECTED_WATERMARK_TS =
  '(CASE WHEN rejected_at IS NOT NULL THEN rejected_at ELSE 0 END)';
const ARTICLE_UNCLEARED_READ_WATERMARK_TS =
  '(CASE WHEN cleared_at IS NULL AND read_at IS NOT NULL THEN read_at ELSE 0 END)';
const ARTICLE_MAX_SAVED_WATERMARK_PAIR = `(CASE WHEN ${ARTICLE_SAVED_WATERMARK_TS} >= ${ARTICLE_SAVED_FALLBACK_WATERMARK_TS} THEN ${ARTICLE_SAVED_WATERMARK_TS} ELSE ${ARTICLE_SAVED_FALLBACK_WATERMARK_TS} END)`;
const ARTICLE_MAX_READ_REJECT_WATERMARK_PAIR = `(CASE WHEN ${ARTICLE_REJECTED_WATERMARK_TS} >= ${ARTICLE_UNCLEARED_READ_WATERMARK_TS} THEN ${ARTICLE_REJECTED_WATERMARK_TS} ELSE ${ARTICLE_UNCLEARED_READ_WATERMARK_TS} END)`;
const ARTICLE_STATE_WATERMARK_EXPR = `CASE WHEN ${ARTICLE_MAX_SAVED_WATERMARK_PAIR} >= ${ARTICLE_MAX_READ_REJECT_WATERMARK_PAIR} THEN ${ARTICLE_MAX_SAVED_WATERMARK_PAIR} ELSE ${ARTICLE_MAX_READ_REJECT_WATERMARK_PAIR} END`;
const ARTICLE_STATE_WATERMARK_PREDICATE =
  'saved = 1 OR saved_at IS NOT NULL OR rejected_at IS NOT NULL OR (cleared_at IS NULL AND read_at IS NOT NULL)';

const SERVER_STATE_WATERMARK_SQL = `SELECT MAX(
  COALESCE((
    SELECT MAX(${HISTORY_WATERMARK_EXPR})
    FROM article_state_history
  ), 0),
  COALESCE((
    SELECT MAX(timestamp)
    FROM user_interactions
    WHERE ${MANUAL_INTERACTION_WATERMARK_PREDICATE}
  ), 0),
  COALESCE((
    SELECT MAX(${ARTICLE_STATE_WATERMARK_EXPR})
    FROM articles
    WHERE ${ARTICLE_STATE_WATERMARK_PREDICATE}
  ), 0)
) AS watermark`;

export function getServerStateWatermark(): number {
  const db = getDb();
  const row = db.prepare(SERVER_STATE_WATERMARK_SQL).get() as
    { watermark: number | null } | undefined;
  return Math.max(0, Math.floor(Number(row?.watermark || 0)));
}

type ArticleStateUpdateRow = {
  id: string;
  state: ArticleState;
  clearedAt: number | null;
};

function batchUpdateArticles(
  updates: ArticleStateUpdateRow[],
  now: number,
  db: Database.Database = getDb(),
): void {
  if (!updates.length) return;
  for (
    let offset = 0;
    offset < updates.length;
    offset += ARTICLE_UPDATE_CHUNK_SIZE
  ) {
    const chunk = updates.slice(offset, offset + ARTICLE_UPDATE_CHUNK_SIZE);
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const params: Array<string | number | null> = [];
    for (const item of chunk) {
      params.push(
        item.id,
        item.state.read ? 1 : 0,
        item.state.readAt,
        item.state.saved ? 1 : 0,
        item.state.savedAt,
        item.state.hidden ? 1 : 0,
        item.state.hiddenAt,
        item.state.thumbsUp ? 1 : 0,
        item.state.boosted ? 1 : 0,
        item.state.thumbsDown ? 1 : 0,
        item.state.rejected ? 1 : 0,
        item.state.rejectedAt,
        item.clearedAt,
        item.state.snoozedUntil ?? null,
      );
    }
    params.push(now);
    db.prepare(
      `WITH state_updates(
         id, read, read_at, saved, saved_at, hidden, hidden_at,
         thumbs_up, boosted, thumbs_down, rejected, rejected_at, cleared_at, snoozed_until
       ) AS (
         VALUES ${valuesSql}
       )
       UPDATE articles SET
         read = state_updates.read,
         read_at = CASE
           WHEN state_updates.read = 1 THEN COALESCE(state_updates.read_at, articles.read_at, articles.updated_at, articles.fetched_at)
           ELSE NULL
         END,
         saved = state_updates.saved,
         saved_at = CASE
           WHEN state_updates.saved = 1 THEN COALESCE(state_updates.saved_at, articles.saved_at, articles.updated_at, articles.fetched_at)
           ELSE NULL
         END,
         hidden = state_updates.hidden,
         hidden_at = state_updates.hidden_at,
         thumbs_up = state_updates.thumbs_up,
         boosted = state_updates.boosted,
         thumbs_down = state_updates.thumbs_down,
         rejected = state_updates.rejected,
         rejected_at = state_updates.rejected_at,
         cleared_at = state_updates.cleared_at,
         snoozed_until = state_updates.snoozed_until,
         state_version = articles.state_version + 1,
         updated_at = ?
       FROM state_updates
       WHERE articles.id = state_updates.id`,
    ).run(...params);
  }
}

type HistoryInsertRow = {
  id: string;
  operationId: string;
  idempotencyKey: string;
  articleId: string;
  action: HistoryAction;
  beforeState: string;
  afterState: string;
  createdAt: number;
};

function batchInsertHistory(
  rows: HistoryInsertRow[],
  db: Database.Database = getDb(),
): void {
  if (!rows.length) return;
  for (
    let offset = 0;
    offset < rows.length;
    offset += HISTORY_INSERT_CHUNK_SIZE
  ) {
    const chunk = rows.slice(offset, offset + HISTORY_INSERT_CHUNK_SIZE);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params: Array<string | number> = [];
    for (const row of chunk) {
      params.push(
        row.id,
        row.operationId,
        row.idempotencyKey,
        row.articleId,
        row.action,
        row.beforeState,
        row.afterState,
        row.createdAt,
      );
    }
    db.prepare(
      `INSERT INTO article_state_history
         (id, operation_id, idempotency_key, article_id, action, before_state, after_state, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  }
}

type InteractionInsertRow = {
  id: string;
  articleId: string;
  interactionType: string;
  timestamp: number;
  metadata: string;
};

function batchInsertInteractions(rows: InteractionInsertRow[]): void {
  if (!rows.length) return;
  const db = getDb();
  for (
    let offset = 0;
    offset < rows.length;
    offset += INTERACTION_INSERT_CHUNK_SIZE
  ) {
    const chunk = rows.slice(offset, offset + INTERACTION_INSERT_CHUNK_SIZE);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params: Array<string | number> = [];
    for (const row of chunk) {
      params.push(
        row.id,
        row.articleId,
        row.interactionType,
        row.timestamp,
        row.metadata,
      );
    }
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ${valuesSql}`,
    ).run(...params);
  }
}

function inspectEnabledWebhooksForEvent(eventType: string): {
  hasMatchingWebhook: boolean;
  credentialWarning: string | null;
} {
  const rows = getDb()
    .prepare('SELECT events, secret, headers FROM webhooks WHERE enabled = 1')
    .all() as Array<{
    events: string;
    secret: string | null;
    headers: string | null;
  }>;
  let hasMatchingWebhook = false;
  let credentialWarning: string | null = null;
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.events);
      const matches =
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every(
          (event) =>
            typeof event === 'string' && ALLOWED_WEBHOOK_EVENTS.has(event),
        ) &&
        parsed.includes(eventType);
      if (!matches) continue;
      hasMatchingWebhook = true;
      if (!credentialWarning) {
        credentialWarning = getUnreadableCredentialError(row);
      }
    } catch {
      // Ignore malformed event list
    }
  }
  return { hasMatchingWebhook, credentialWarning };
}

export function applyArticleState(
  input: ArticleStateMutationInput,
): StateMutationResult;
export function applyArticleState(
  articleIds: string[],
  patch: ArticleStatePatch,
  options?: {
    action?: string;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
    feedbackArticleIds?: string[];
  },
): StateMutationResult;
export function applyArticleState(
  inputOrArticleIds: ArticleStateMutationInput | string[],
  patch: ArticleStatePatch = {},
  options: {
    action?: string;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
    feedbackArticleIds?: string[];
  } = {},
): StateMutationResult {
  const input: {
    articleIds: string[];
    action: HistoryAction;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
    feedbackArticleIds?: string[];
    queuedAt?: number;
    expectedStateVersion?: number;
    hideOnOpen?: boolean;
    skipFeedback?: boolean;
    snoozedUntil?: number | null;
    patch?: ArticleStatePatch;
  } = Array.isArray(inputOrArticleIds)
    ? {
        articleIds: inputOrArticleIds,
        action:
          options.action === 'state_change' ||
          (typeof options.action === 'string' &&
            ARTICLE_STATE_ACTIONS.includes(
              options.action as ArticleStateAction,
            ))
            ? (options.action as HistoryAction)
            : 'state_change',
        idempotencyKey: options.idempotencyKey,
        visibleArticleIds: options.visibleArticleIds,
        feedbackArticleIds: options.feedbackArticleIds,
        patch,
      }
    : inputOrArticleIds;

  if (
    input.action !== 'state_change' &&
    !ARTICLE_STATE_ACTIONS.includes(input.action)
  ) {
    throw new ArticleStateError('Unsupported article state action');
  }
  if (input.hideOnOpen !== undefined && typeof input.hideOnOpen !== 'boolean') {
    throw new ArticleStateError('hideOnOpen must be a boolean', 400);
  }
  if (
    input.feedbackArticleIds !== undefined &&
    (!Array.isArray(input.feedbackArticleIds) ||
      !input.feedbackArticleIds.every((id) => typeof id === 'string'))
  ) {
    throw new ArticleStateError(
      'feedbackArticleIds must be an array of strings',
      400,
    );
  }
  const scopedFeedbackArticleIds =
    input.feedbackArticleIds !== undefined
      ? new Set(
          input.feedbackArticleIds
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        )
      : null;
  if (
    input.skipFeedback !== undefined &&
    typeof input.skipFeedback !== 'boolean'
  ) {
    throw new ArticleStateError('skipFeedback must be a boolean', 400);
  }
  const now = Date.now();
  if (input.action === 'snooze') {
    if (!isValidArticleSnoozeTimestamp(input.snoozedUntil, now)) {
      throw new ArticleStateError(
        'snoozed_until must be a future timestamp in milliseconds',
        400,
      );
    }
  }
  const articleIds = normalizeArticleIds(input.articleIds);
  const hasExplicitIdempotencyKey = Boolean(input.idempotencyKey?.trim());
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const replay = existingMutation(idempotencyKey, input.action, articleIds);
  if (replay) return replay;

  const db = getDb();
  const operationId = crypto.randomUUID();
  const stateTimestamp =
    input.queuedAt !== undefined && Number.isFinite(input.queuedAt)
      ? Math.min(now, input.queuedAt)
      : now;
  const firstOpenArticleIds = new Set<string>();
  let shouldWakePoller = false;
  let serverRevision = 0;
  let previousServerStateAt = 0;
  let serverStateAt = 0;
  const changes = db
    .transaction(() => {
      const hideOnOpen =
        input.action === 'open'
          ? typeof input.hideOnOpen === 'boolean'
            ? input.hideOnOpen
            : (
                db
                  .prepare(
                    "SELECT value FROM app_settings WHERE key = 'hide_on_open'",
                  )
                  .get() as { value: string } | undefined
              )?.value === 'true'
          : false;
      const beforeStates = getStatesMap(articleIds);
      for (const articleId of articleIds) {
        const before = beforeStates.get(articleId);
        if (!before) {
          throw new ArticleStateError('Article not found', 404);
        }
        if (
          input.expectedStateVersion !== undefined &&
          before.stateVersion !== input.expectedStateVersion
        ) {
          throw new ArticleStateError('Article state version conflict', 409);
        }
      }

      const explicitlyHiddenIds =
        input.action === 'hide'
          ? getExplicitlyHiddenArticleIds(
              articleIds.filter((id) => beforeStates.get(id)?.hidden),
            )
          : new Set<string>();
      const activelyHiddenIds =
        input.action === 'thumbs_up'
          ? getActivelyHiddenArticleIds(
              articleIds.filter((id) => beforeStates.get(id)?.hidden),
            )
          : new Set<string>();
      const checkOpenHide =
        input.action === 'unread' ||
        (input.action === 'state_change' &&
          input.patch?.read === false &&
          input.patch?.hidden === undefined);
      const hideReasonsById = checkOpenHide
        ? getArticleHideReasonsMap(
            articleIds.filter((id) => beforeStates.get(id)?.hidden),
          )
        : new Map<string, string | null>();

      const planned = articleIds.map((articleId) => {
        const before = beforeStates.get(articleId)!;
        const keepHiddenOnThumbsUp =
          input.action === 'thumbs_up' && before.hidden
            ? activelyHiddenIds.has(articleId)
            : false;
        const next = stateAfterAction(
          before,
          input.action,
          stateTimestamp,
          input.patch,
          {
            hideOnOpen,
            keepHiddenOnThumbsUp,
            snoozedUntil: input.snoozedUntil,
          },
        );
        const clearingOpenHide =
          checkOpenHide &&
          before.hidden &&
          hideReasonsById.get(articleId) === 'hide_on_open';
        if (clearingOpenHide) {
          next.hidden = false;
          next.hiddenAt = null;
        }
        // A model or hide-on-open may already have set hidden=1. A user's
        // explicit Hide still needs a reversible state change so its preference
        // delta and heuristic penalty are recorded independently.
        if (input.action === 'hide' && before.hidden) {
          if (explicitlyHiddenIds.has(articleId) || before.rejected) {
            next.hiddenAt = before.hiddenAt;
          } else {
            next.hiddenAt = Math.max(
              stateTimestamp,
              (before.hiddenAt ?? 0) + 1,
            );
          }
        }
        const shouldClearClearedAt =
          ((before.clearedAt ?? null) !== null &&
            (next.clearedAt ?? null) === null) ||
          (before.hidden && !next.hidden) ||
          input.action === 'unhide' ||
          input.action === 'unreject' ||
          input.action === 'restore' ||
          input.action === 'boost' ||
          input.action === 'reject' ||
          (input.action === 'state_change' && input.patch?.hidden === false);
        if (shouldClearClearedAt && (before.clearedAt ?? null) !== null) {
          next.clearedAt = null;
        }
        const changed = !sameState(before, next);
        return {
          articleId,
          before,
          next,
          changed,
          clearingOpenHide,
          shouldClearClearedAt,
        };
      });

      if (input.queuedAt !== undefined && Number.isFinite(input.queuedAt)) {
        const conflictCheckIds = planned
          .filter(
            (item) =>
              (item.before.clearedAt ?? null) !== null ||
              !sameState(item.before, item.next),
          )
          .map((item) => item.articleId);
        if (conflictCheckIds.length > 0) {
          const latestMap = latestServerStateMutationMap(
            conflictCheckIds,
            input.action,
            input.patch,
            { hideOnOpen },
          );
          for (const articleId of conflictCheckIds) {
            if ((latestMap.get(articleId) || 0) > input.queuedAt) {
              throw new ArticleStateError(
                'Article state changed more recently on the server',
                409,
              );
            }
          }
        }
      }

      previousServerStateAt = getServerStateWatermark();

      const pendingUpdates: ArticleStateUpdateRow[] = [];
      const changedLookupIds: string[] = [];
      const openHideClearedIds: string[] = [];
      for (const item of planned) {
        if (!item.changed) continue;
        changedLookupIds.push(item.articleId);
        if (item.clearingOpenHide) {
          openHideClearedIds.push(item.articleId);
        }
        pendingUpdates.push({
          id: item.articleId,
          state: item.next,
          clearedAt: item.shouldClearClearedAt
            ? null
            : (item.next.clearedAt ?? null),
        });
      }
      const openHideClearedSet = new Set(openHideClearedIds);

      batchUpdateArticles(pendingUpdates, now);
      batchMarkOpenAutoHideUndone(openHideClearedIds, operationId, now);

      // Compatibility triggers can fill missing timestamps on older rows.
      const afterStates =
        changedLookupIds.length > 0
          ? getStatesMap(changedLookupIds)
          : new Map<string, ArticleState>();

      const output: StateChange[] = [];
      const historyRows: HistoryInsertRow[] = [];
      for (const item of planned) {
        const after = item.changed
          ? (afterStates.get(item.articleId) ?? item.next)
          : item.before;
        const stateChanged = !sameState(item.before, after);
        if (
          stateChanged ||
          input.action !== 'open' ||
          hasExplicitIdempotencyKey
        ) {
          historyRows.push({
            id: crypto.randomUUID(),
            operationId,
            idempotencyKey,
            articleId: item.articleId,
            action: input.action,
            beforeState: JSON.stringify(item.before),
            afterState: JSON.stringify(after),
            createdAt: now,
          });
        }
        output.push({
          articleId: item.articleId,
          action: input.action,
          changed: stateChanged,
          before: item.before,
          after,
          operationId,
          idempotencyKey,
          createdAt: now,
          undoneAt: null,
        });
      }
      batchInsertHistory(historyRows);

      const supersededByArticle = new Map<string, ReversibleAction[]>();
      let reversedNegativeFeedback = false;
      if (ARTICLE_STATE_ACTIONS.includes(input.action as ArticleStateAction)) {
        const actionName = input.action as ArticleStateAction;
        for (const change of output) {
          if (!change.changed) continue;
          const baseSuperseded = actionsSupersededByAction(
            actionName,
            change.before,
          );
          const superseded =
            actionName === 'thumbs_up' &&
            change.before.hidden &&
            !change.after.hidden
              ? [...new Set([...baseSuperseded, 'hide' as const])]
              : baseSuperseded;
          if (!superseded.length) continue;
          if (superseded.includes('reject') || superseded.includes('hide')) {
            reversedNegativeFeedback = true;
          }
          supersededByArticle.set(change.articleId, superseded);
        }
      }
      const { undoneOperations, reversedFeatures } =
        reverseSupersededInteractionsBatch(
          supersededByArticle,
          operationId,
          now,
        );

      const preserveHiddenArticleIds = output
        .filter((change) => change.changed && change.after.hidden)
        .map((change) => change.articleId);
      const feedbackType =
        input.action === 'reject'
          ? 'thumbs_down'
          : input.action === 'thumbs_up' ||
              input.action === 'boost' ||
              input.action === 'save' ||
              input.action === 'hide' ||
              (input.action === 'read' && input.skipFeedback !== true)
            ? input.action
            : null;
      if (feedbackType) {
        const changedArticleIds = output
          .filter((change) => change.changed)
          .map((change) => change.articleId);
        const targetFeedbackArticleIds =
          scopedFeedbackArticleIds !== null
            ? changedArticleIds.filter((id) => scopedFeedbackArticleIds.has(id))
            : changedArticleIds;
        if (targetFeedbackArticleIds.length) {
          // Keep preference learning and its durable refresh marker atomic with
          // the idempotent state mutation, so a replay can never lose the vote.
          const refresh = refreshRankingAfterFeedback({
            articleIds: targetFeedbackArticleIds,
            type: feedbackType,
            visibleArticleIds: input.visibleArticleIds,
            operationId,
            idempotencyKey,
            queuedAt: input.queuedAt,
            extraFeatureKeys: [...reversedFeatures],
            includeFeedSiblings: feedbackType !== 'read',
            preserveHiddenArticleIds,
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        } else if (reversedFeatures.size > 0) {
          const refresh = refreshRankingAfterReversal({
            articleIds: changedArticleIds,
            changedFeatureKeys: [...reversedFeatures],
            visibleArticleIds: input.visibleArticleIds,
            includeFeedSiblings: false,
            preserveHiddenArticleIds,
            allowAutoHideReconcileUnhide: reversedNegativeFeedback,
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      } else if (input.action === 'open') {
        const autoHideRows: InteractionInsertRow[] = [];
        for (const change of output) {
          const promotedClearedOpen =
            (change.before.clearedAt ?? null) !== null &&
            (change.after.clearedAt ?? null) === null;
          if (
            (!change.before.hidden || promotedClearedOpen) &&
            change.after.hidden
          ) {
            // Automatic hides are state management, not negative feedback.
            autoHideRows.push({
              id: crypto.randomUUID(),
              articleId: change.articleId,
              interactionType: 'hide',
              timestamp: now,
              metadata: interactionMetadata(operationId, idempotencyKey, {
                auto: true,
                reason: 'hide_on_open',
              }),
            });
          }
        }
        if (autoHideRows.length > 0) {
          const autoHideIds = autoHideRows.map((row) => row.articleId);
          for (
            let offset = 0;
            offset < autoHideIds.length;
            offset += UPDATE_IN_CHUNK_SIZE
          ) {
            const chunk = autoHideIds.slice(
              offset,
              offset + UPDATE_IN_CHUNK_SIZE,
            );
            db.prepare(
              `DELETE FROM user_interactions
             WHERE article_id IN (${chunk.map(() => '?').join(', ')})
               AND interaction_type = 'hide'
               AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 1
               AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.reason'), '') = 'hide_on_open'
               AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) != 0`,
            ).run(...chunk);
          }
        }
        batchInsertInteractions(autoHideRows);

        const alreadyOpenedIds = new Set<string>();
        const candidateIds = output.map((change) => change.articleId);
        for (
          let offset = 0;
          offset < candidateIds.length;
          offset += SELECT_IN_CHUNK_SIZE
        ) {
          const chunk = candidateIds.slice(
            offset,
            offset + SELECT_IN_CHUNK_SIZE,
          );
          const rows = db
            .prepare(
              `SELECT DISTINCT article_id
             FROM user_interactions
             WHERE article_id IN (${chunk.map(() => '?').join(', ')})
               AND interaction_type = 'open'
               AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0`,
            )
            .all(...chunk) as Array<{ article_id: string }>;
          for (const row of rows) {
            alreadyOpenedIds.add(row.article_id);
          }
        }

        const firstOpenChanges: StateChange[] = [];
        const repeatChangedIds: string[] = [];
        for (const change of output) {
          const promotedClearedOpen =
            (change.before.clearedAt ?? null) !== null &&
            (change.after.clearedAt ?? null) === null;
          const eligibleForOpenSignal =
            (promotedClearedOpen ||
              (!change.before.read && !change.before.hidden)) &&
            !change.before.rejected &&
            !change.before.thumbsDown;
          const feedbackAllowed =
            scopedFeedbackArticleIds === null ||
            scopedFeedbackArticleIds.has(change.articleId);
          if (
            feedbackAllowed &&
            eligibleForOpenSignal &&
            !alreadyOpenedIds.has(change.articleId)
          ) {
            alreadyOpenedIds.add(change.articleId);
            firstOpenArticleIds.add(change.articleId);
            firstOpenChanges.push(change);
          } else if (change.changed) {
            repeatChangedIds.push(change.articleId);
          }
        }

        if (firstOpenChanges.length > 0) {
          const firstOpenIds = firstOpenChanges.map(
            (change) => change.articleId,
          );
          for (
            let offset = 0;
            offset < firstOpenIds.length;
            offset += UPDATE_IN_CHUNK_SIZE
          ) {
            const chunk = firstOpenIds.slice(
              offset,
              offset + UPDATE_IN_CHUNK_SIZE,
            );
            db.prepare(
              `DELETE FROM user_interactions
             WHERE article_id IN (${chunk.map(() => '?').join(', ')})
               AND interaction_type = 'open'
               AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) != 0`,
            ).run(...chunk);
          }
          const refresh = refreshRankingAfterFeedback({
            articleIds: firstOpenIds,
            type: 'open',
            visibleArticleIds: input.visibleArticleIds,
            operationId,
            idempotencyKey,
            queuedAt: input.queuedAt,
            includeFeedSiblings: false,
            preserveHiddenArticleIds,
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }

        if (repeatChangedIds.length > 0) {
          withScoreMutationContext({ db, reason: 'hide_on_open' }, () => {
            updateHeuristicScores(repeatChangedIds);
          });
        }
      } else if (
        input.action === 'unread' ||
        input.action === 'unsave' ||
        input.action === 'unhide' ||
        input.action === 'unreject' ||
        input.action === 'restore' ||
        input.action === 'unthumbs_up'
      ) {
        const changedItems = output.filter((change) => change.changed);
        if (changedItems.length) {
          const changedArticleIds = changedItems.map(
            (change) => change.articleId,
          );
          batchInsertInteractions(
            changedItems.map((change) => ({
              id: crypto.randomUUID(),
              articleId: change.articleId,
              interactionType: input.action,
              timestamp: now,
              metadata: interactionMetadata(operationId, idempotencyKey, {
                ...(input.queuedAt !== undefined
                  ? { queued_at: input.queuedAt }
                  : {}),
                undo_of_operation_ids:
                  undoneOperations.get(change.articleId) || [],
              }),
            })),
          );
          const refresh = withScoreMutationContext(
            {
              db,
              reason: input.action === 'unread' ? 'unread' : 'reversal',
              triggerArticleId:
                changedArticleIds.length === 1 ? changedArticleIds[0] : null,
            },
            () =>
              refreshRankingAfterReversal({
                articleIds: changedArticleIds,
                changedFeatureKeys: [...reversedFeatures],
                visibleArticleIds: input.visibleArticleIds,
                includeFeedSiblings: input.action !== 'unread',
                preserveHiddenArticleIds,
                allowAutoHideReconcileUnhide: reversedNegativeFeedback,
                wakePoller: false,
              }),
          );
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      } else if (input.action === 'state_change') {
        const changedItems = output.filter((change) => change.changed);
        if (changedItems.length) {
          const changedArticleIds = changedItems.map(
            (change) => change.articleId,
          );
          const patchSuperseded = new Map<string, ReversibleAction[]>();
          let hasExplicitPatchChange = false;
          for (const change of changedItems) {
            if (
              change.before.saved !== change.after.saved ||
              change.before.thumbsUp !== change.after.thumbsUp ||
              change.before.boosted !== change.after.boosted ||
              change.before.rejected !== change.after.rejected ||
              change.before.thumbsDown !== change.after.thumbsDown ||
              (change.before.hidden !== change.after.hidden &&
                !openHideClearedSet.has(change.articleId))
            ) {
              hasExplicitPatchChange = true;
            }
            const patchActions: ReversibleAction[] = [];
            if (
              change.before.hidden &&
              !change.after.hidden &&
              !openHideClearedSet.has(change.articleId)
            ) {
              patchActions.push('hide');
            }
            if (change.before.rejected && !change.after.rejected)
              patchActions.push('reject');
            if (change.before.saved && !change.after.saved)
              patchActions.push('save');
            if (change.before.read && !change.after.read) {
              patchActions.push('read', 'open');
            }
            if (
              (change.before.thumbsUp && !change.after.thumbsUp) ||
              (change.before.boosted && !change.after.boosted)
            ) {
              patchActions.push('thumbs_up', 'boost');
            }
            if (
              patchActions.includes('hide') ||
              patchActions.includes('reject')
            ) {
              reversedNegativeFeedback = true;
            }
            if (patchActions.length > 0) {
              patchSuperseded.set(change.articleId, patchActions);
            }
          }
          const patchReversal = reverseSupersededInteractionsBatch(
            patchSuperseded,
            operationId,
            now,
          );
          for (const key of patchReversal.reversedFeatures) {
            reversedFeatures.add(key);
          }
          const patchMarkedUnread = changedItems.some(
            (change) => change.before.read && !change.after.read,
          );
          const patchMarkedRead =
            !patchMarkedUnread &&
            changedItems.some(
              (change) => !change.before.read && change.after.read,
            );
          const refresh = withScoreMutationContext(
            {
              db,
              reason: patchMarkedUnread
                ? 'unread'
                : patchMarkedRead
                  ? 'read'
                  : 'reversal',
              triggerArticleId:
                changedArticleIds.length === 1 ? changedArticleIds[0] : null,
            },
            () =>
              refreshRankingAfterReversal({
                articleIds: changedArticleIds,
                changedFeatureKeys: [...reversedFeatures],
                visibleArticleIds: input.visibleArticleIds,
                includeFeedSiblings: hasExplicitPatchChange,
                preserveHiddenArticleIds,
                allowAutoHideReconcileUnhide: reversedNegativeFeedback,
                wakePoller: false,
              }),
          );
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      }
      const changedForAi = output
        .filter((change) => change.changed)
        .map((change) => change.articleId);
      if (changedForAi.length > 0) {
        settlePendingAiMetadataIfIneligibleForArticles(changedForAi, now, db);
        if (
          input.action === 'save' ||
          input.action === 'unhide' ||
          input.action === 'unreject' ||
          input.action === 'restore' ||
          input.action === 'boost' ||
          input.action === 'thumbs_up' ||
          input.action === 'state_change'
        ) {
          if (enqueueAiForEligibleArticles(changedForAi, { now }) > 0) {
            shouldWakePoller = true;
          }
        }
      }
      serverRevision =
        changedForAi.length > 0 || firstOpenArticleIds.size > 0
          ? bumpServerStateRevision(db, now)
          : getServerStateRevision(db);
      serverStateAt = getServerStateWatermark();
      return output;
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  const webhookEventType =
    input.action === 'read' || input.action === 'open'
      ? 'article.read'
      : input.action === 'save'
        ? 'article.saved'
        : input.action === 'thumbs_up' || input.action === 'boost'
          ? 'article.thumbs_up'
          : null;
  if (webhookEventType) {
    const webhookArticleIds = changes
      .filter((change) => {
        if (input.action === 'open') {
          return (
            firstOpenArticleIds.has(change.articleId) &&
            (!change.before.read ||
              (change.before.clearedAt ?? null) !== null) &&
            change.after.read
          );
        }
        if (!change.changed) return false;
        if (webhookEventType === 'article.read') {
          return (
            (!change.before.read ||
              (change.before.clearedAt ?? null) !== null) &&
            change.after.read
          );
        }
        if (webhookEventType === 'article.saved') {
          return !change.before.saved && change.after.saved;
        }
        return !change.before.thumbsUp && change.after.thumbsUp;
      })
      .map((change) => change.articleId);
    let webhookWarning: string | null = null;
    if (webhookArticleIds.length > 0) {
      const inspected = inspectEnabledWebhooksForEvent(webhookEventType);
      if (inspected.hasMatchingWebhook) {
        if (
          webhookEventType === 'article.saved' ||
          webhookEventType === 'article.thumbs_up'
        ) {
          webhookWarning = inspected.credentialWarning;
        }
        const payloadsById = buildArticleWebhookPayloadsBatch(
          webhookArticleIds,
          db,
        );
        const webhookEvents: WebhookEvent[] = [];
        for (const articleId of webhookArticleIds) {
          const webhookPayload = payloadsById.get(articleId);
          if (webhookPayload) {
            webhookEvents.push({
              type: webhookEventType,
              timestamp: now,
              payload: webhookPayload,
              idempotencyKey: `${operationId}:${webhookEventType}:${articleId}`,
            });
          }
        }
        if (webhookEvents.length > 0) {
          if (
            'dispatchWebhookEventsBatch' in webhooksMod &&
            typeof webhooksMod.dispatchWebhookEventsBatch === 'function'
          ) {
            void webhooksMod.dispatchWebhookEventsBatch(webhookEvents);
          } else {
            for (const event of webhookEvents) {
              void webhooksMod.dispatchWebhookEvent(event);
            }
          }
        }
      }
    }
    return {
      operationId,
      idempotencyKey,
      idempotent: false,
      serverRevision,
      previousServerStateAt,
      serverStateAt,
      changes,
      ...(webhookWarning ? { warning: webhookWarning } : {}),
    };
  }
  return {
    operationId,
    idempotencyKey,
    idempotent: false,
    serverRevision,
    previousServerStateAt,
    serverStateAt,
    changes,
  };
}

function markOperationInteractionsUndoneBatch(
  operationsByArticle: Map<string, string>,
  undoOperationId: string,
  now: number,
): { reversedKeys: string[]; articleIds: string[] } {
  if (operationsByArticle.size === 0) {
    return { reversedKeys: [], articleIds: [] };
  }
  const articleIds = [...operationsByArticle.keys()];
  const db = getDb();
  const matchedEvents: InteractionFeedbackRow[] = [];

  for (
    let offset = 0;
    offset < articleIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = articleIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, article_id, interaction_type, timestamp, metadata,
                COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.operation_id'), '') AS op_id,
                0 AS is_auto
         FROM user_interactions
         WHERE article_id IN (${chunk.map(() => '?').join(', ')})
           AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0
         ORDER BY rowid ASC`,
      )
      .all(...chunk) as InteractionFeedbackRow[];
    for (const row of rows) {
      if (row.op_id && operationsByArticle.get(row.article_id) === row.op_id) {
        matchedEvents.push(row);
      }
    }
  }

  if (!matchedEvents.length) return { reversedKeys: [], articleIds: [] };

  const parsedMetadataByEvent = matchedEvents.map((event) =>
    parseInteractionMetadata(event.metadata),
  );
  const reversedKeys = reversePreferenceMemoryDeltasBatch(
    matchedEvents.map((event, index) => ({
      deltas: parsedMetadataByEvent[index].preference_suppressed
        ? undefined
        : parsedMetadataByEvent[index].preference_deltas,
      timestamp: Number(event.timestamp),
    })),
  );
  batchMarkInteractionsUndone(
    matchedEvents.map((event, index) => ({
      id: event.id,
      metadata: parsedMetadataByEvent[index],
    })),
    undoOperationId,
    now,
  );
  return {
    reversedKeys,
    articleIds: [...new Set(matchedEvents.map((event) => event.article_id))],
  };
}

function restoreInteractionsUndoneByBatch(
  operationsByArticle: Map<string, string>,
): string[] {
  if (operationsByArticle.size === 0) return [];
  const articleIds = [...operationsByArticle.keys()];
  const db = getDb();
  const matchedRows: Array<{
    id: string;
    article_id: string;
    interaction_type: string;
    timestamp: number;
    metadata: string | null;
    undo_op_id: string;
  }> = [];

  for (
    let offset = 0;
    offset < articleIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = articleIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, article_id, interaction_type, timestamp, metadata,
                COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undo_operation_id'), '') AS undo_op_id
         FROM user_interactions
         WHERE article_id IN (${chunk.map(() => '?').join(', ')})
           AND json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undo_operation_id') IS NOT NULL
         ORDER BY rowid ASC`,
      )
      .all(...chunk) as Array<{
      id: string;
      article_id: string;
      interaction_type: string;
      timestamp: number;
      metadata: string | null;
      undo_op_id: string;
    }>;
    for (const row of rows) {
      if (
        row.undo_op_id &&
        operationsByArticle.get(row.article_id) === row.undo_op_id
      ) {
        matchedRows.push(row);
      }
    }
  }

  if (!matchedRows.length) return [];

  const reversibleTypes = new Set<InteractionType>([
    'hide',
    'thumbs_down',
    'save',
    'read',
    'open',
    'thumbs_up',
    'boost',
  ]);
  const parsedMetadataByRow = matchedRows.map((row) =>
    parseInteractionMetadata(row.metadata),
  );
  const learnableIndices: number[] = [];
  const restorableEvents: Array<{ deltas: unknown; timestamp: number }> = [];
  matchedRows.forEach((row, index) => {
    const metadata = parsedMetadataByRow[index];
    const hasActiveDeltas =
      Array.isArray(metadata.preference_deltas) &&
      metadata.preference_deltas.length > 0;
    const isNonEvidenceMarker =
      Boolean(metadata.auto) ||
      (Boolean(metadata.training_reset_at) && !hasActiveDeltas);
    if (
      !isNonEvidenceMarker &&
      !metadata.preference_suppressed &&
      reversibleTypes.has(row.interaction_type as InteractionType)
    ) {
      learnableIndices.push(index);
      restorableEvents.push({
        deltas: metadata.preference_deltas,
        timestamp: Number(row.timestamp),
      });
    }
  });

  const { changedFeatureKeys, restoredDeltasByEvent } =
    restorePreferenceMemoryDeltasBatch(restorableEvents);
  const deltasByRowIndex = new Map<number, unknown>();
  learnableIndices.forEach((rowIndex, itemIdx) => {
    const restored = restoredDeltasByEvent[itemIdx];
    if (restored !== null) {
      deltasByRowIndex.set(rowIndex, restored);
    }
  });

  const metadataUpdates = matchedRows.map((row, index) => {
    const metadata = parsedMetadataByRow[index] || {};
    delete metadata.undone_at;
    delete metadata.undo_operation_id;
    const hasActiveDeltas =
      Array.isArray(metadata.preference_deltas) &&
      metadata.preference_deltas.length > 0;
    const isNonEvidenceMarker =
      Boolean(metadata.auto) ||
      (Boolean(metadata.training_reset_at) && !hasActiveDeltas);
    if (isNonEvidenceMarker) {
      delete metadata.preference_deltas;
    } else if (deltasByRowIndex.has(index)) {
      metadata.preference_deltas = deltasByRowIndex.get(index);
    }
    return {
      id: row.id,
      metadata: JSON.stringify(metadata),
    };
  });

  batchUpdateInteractionMetadata(metadataUpdates);

  return changedFeatureKeys;
}

export function undoArticleState(input: {
  operationId?: string;
  idempotencyKey?: string;
  visibleArticleIds?: unknown;
  stateHistoryAnchor?: string | null;
}): UndoResult;
export function undoArticleState(operationId: string): UndoResult;
export function undoArticleState(
  input:
    | {
        operationId?: string;
        idempotencyKey?: string;
        visibleArticleIds?: unknown;
        stateHistoryAnchor?: string | null;
      }
    | string,
): UndoResult {
  const operationId =
    typeof input === 'string' ? input.trim() : input.operationId?.trim();
  const idempotencyKey =
    typeof input === 'string' ? undefined : input.idempotencyKey?.trim();
  const clientAnchor =
    typeof input === 'string' ? undefined : input.stateHistoryAnchor;
  if (!operationId && !idempotencyKey) {
    throw new ArticleStateError('operationId or idempotencyKey is required');
  }

  const db = getDb();
  const preSnapshot = captureStateSnapshot(db);
  const previousServerStateAt = getServerStateWatermark();
  const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);
  const where = operationId ? 'operation_id = ?' : 'idempotency_key = ?';
  const value = operationId || idempotencyKey;
  const rows = db
    .prepare(
      `SELECT id, operation_id, idempotency_key, article_id, action,
              before_state, after_state, created_at, undone_at
       FROM article_state_history WHERE ${where}
       ORDER BY created_at ASC, id ASC`,
    )
    .all(value) as HistoryRow[];
  if (rows.length === 0) {
    throw new ArticleStateError('State operation not found', 404);
  }

  if (rows.every((row) => row.undone_at !== null)) {
    return {
      operationId: rows[0].operation_id,
      idempotencyKey: rows[0].idempotency_key,
      alreadyUndone: true,
      previousServerStateAt,
      serverStateAt: previousServerStateAt,
      previousServerRevision: preSnapshot.revision,
      serverRevision: preSnapshot.revision,
      stateLineageId: preSnapshot.stateLineageId,
      previousStateHistoryAnchor: preSnapshot.historyAnchor,
      stateHistoryAnchor: preSnapshot.historyAnchor,
      ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
      restoredArticleIds: [],
      conflicts: [],
    };
  }

  const undoOperationId = crypto.randomUUID();
  const now = Date.now();
  let shouldWakePoller = false;
  let serverRevision = 0;
  const restoredArticleIds = db
    .transaction(() => {
      const activeRows = rows.filter((row) => row.undone_at === null);
      const currentStates = getStatesMap(
        activeRows.map((row) => row.article_id),
      );

      const restored: string[] = [];
      const changedRestored: string[] = [];
      const preserveHiddenArticleIds: string[] = [];
      const historyIdsToMarkUndone: string[] = [];
      const pendingArticleRestores: ArticleStateUpdateRow[] = [];
      const operationsByArticle = new Map<string, string>();
      const rejectionChanges: string[] = [];
      const autoHideArticlesToClear: string[] = [];
      const unreadRestoredArticleIds: string[] = [];
      const reversedFeatures = new Set<string>();
      let canUnhideSiblings = false;
      let hasExplicitUndoChange = false;

      const createAutoHideDivergenceStmts = () => ({
        getOperationMaxInteractionRowidStmt: db.prepare(
          `SELECT MAX(rowid) AS max_rowid
           FROM user_interactions
           WHERE article_id = ?
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.operation_id'), '') = ?`,
        ),
        hasLaterHistoryStmt: db.prepare(
          `SELECT 1 FROM article_state_history
           WHERE article_id = ?
             AND undone_at IS NULL
             AND before_state != after_state
             AND id != ?
             AND (
               created_at > ?
               OR (created_at = ? AND rowid > (SELECT rowid FROM article_state_history WHERE id = ?))
             )
           LIMIT 1`,
        ),
        hasLaterManualInteractionAfterRowidStmt: db.prepare(
          `SELECT 1 FROM user_interactions
           WHERE article_id = ?
             AND interaction_type != 'open'
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 0
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0
             AND rowid > ?
           LIMIT 1`,
        ),
        hasLaterManualInteractionAfterTimestampStmt: db.prepare(
          `SELECT 1 FROM user_interactions
           WHERE article_id = ?
             AND interaction_type != 'open'
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 0
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0
             AND timestamp > ?
           LIMIT 1`,
        ),
        findInterveningAutoHideAfterRowidStmt: db.prepare(
          `SELECT COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) AS undone_at
           FROM user_interactions
           WHERE article_id = ?
             AND interaction_type = 'hide'
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 1
             AND json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.reason') = 'preference_model'
             AND (
               rowid > ?
               OR COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) >= ?
             )
           ORDER BY timestamp DESC, rowid DESC`,
        ),
        findInterveningAutoHideAfterTimestampStmt: db.prepare(
          `SELECT COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) AS undone_at
           FROM user_interactions
           WHERE article_id = ?
             AND interaction_type = 'hide'
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 1
             AND json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.reason') = 'preference_model'
             AND (
               timestamp >= ?
               OR COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) >= ?
             )
           ORDER BY timestamp DESC, rowid DESC`,
        ),
      });

      let autoHideDivergenceStmts: ReturnType<
        typeof createAutoHideDivergenceStmts
      > | null = null;

      const getAutoHideDivergenceStmts = () => {
        autoHideDivergenceStmts ??= createAutoHideDivergenceStmts();
        return autoHideDivergenceStmts;
      };

      const isAutoPreferenceHideOnlyDivergence = (
        row: HistoryRow,
        after: ArticleState,
        current: ArticleState,
      ): boolean => {
        if (current.stateVersion < after.stateVersion) return false;
        if (!sameNonHiddenState(current, after)) return false;
        const stmts = getAutoHideDivergenceStmts();
        if (
          stmts.hasLaterHistoryStmt.get(
            row.article_id,
            row.id,
            row.created_at,
            row.created_at,
            row.id,
          )
        ) {
          return false;
        }
        const opRowidResult = stmts.getOperationMaxInteractionRowidStmt.get(
          row.article_id,
          row.operation_id,
        ) as { max_rowid: number | null } | undefined;
        const opMaxRowid = opRowidResult?.max_rowid ?? null;
        if (opMaxRowid !== null) {
          if (
            stmts.hasLaterManualInteractionAfterRowidStmt.get(
              row.article_id,
              opMaxRowid,
            )
          ) {
            return false;
          }
        } else if (
          stmts.hasLaterManualInteractionAfterTimestampStmt.get(
            row.article_id,
            row.created_at,
          )
        ) {
          return false;
        }
        if (current.hidden && hasExplicitHide(row.article_id)) {
          return false;
        }
        const autoEvents = (
          opMaxRowid !== null
            ? stmts.findInterveningAutoHideAfterRowidStmt.all(
                row.article_id,
                opMaxRowid,
                row.created_at,
              )
            : stmts.findInterveningAutoHideAfterTimestampStmt.all(
                row.article_id,
                row.created_at,
                row.created_at,
              )
        ) as Array<{ undone_at: number }>;
        if (autoEvents.length === 0) return false;
        if (!after.hidden && current.hidden) {
          return autoEvents.some((ev) => Number(ev.undone_at || 0) === 0);
        }
        if (after.hidden && !current.hidden) {
          return autoEvents.some(
            (ev) => Number(ev.undone_at || 0) >= row.created_at,
          );
        }
        return autoEvents.some(
          (ev) => Number(ev.undone_at || 0) >= row.created_at,
        );
      };

      for (const row of activeRows) {
        const before = parseState(row.before_state);
        const after = parseState(row.after_state);
        const current = currentStates.get(row.article_id);
        if (!current) {
          throw new ArticleStateError('Article not found', 404);
        }
        const exactMatch =
          current.stateVersion === after.stateVersion &&
          sameState(current, after);
        if (
          !exactMatch &&
          !isAutoPreferenceHideOnlyDivergence(row, after, current)
        ) {
          continue;
        }
        if (sameState(before, after)) {
          historyIdsToMarkUndone.push(row.id);
          restored.push(row.article_id);
          continue;
        }

        const restoredState: ArticleState =
          after.hidden &&
          !current.hidden &&
          before.hidden &&
          !hasExplicitHide(row.article_id)
            ? { ...before, hidden: false, hiddenAt: null, clearedAt: null }
            : before;

        pendingArticleRestores.push({
          id: row.article_id,
          state: restoredState,
          clearedAt: restoredState.clearedAt ?? null,
        });
        if (!restoredState.hidden && current.hidden) {
          autoHideArticlesToClear.push(row.article_id);
        }
        if (after.read && !restoredState.read && !restoredState.hidden) {
          unreadRestoredArticleIds.push(row.article_id);
        }
        currentStates.set(row.article_id, {
          ...restoredState,
          stateVersion: current.stateVersion + 1,
        });
        historyIdsToMarkUndone.push(row.id);
        if (restoredState.hidden) {
          preserveHiddenArticleIds.push(row.article_id);
        }
        if (
          row.action === 'reject' ||
          row.action === 'hide' ||
          row.action === 'unsave' ||
          row.action === 'unthumbs_up' ||
          row.action === 'unread'
        ) {
          canUnhideSiblings = true;
        } else if (row.action === 'state_change') {
          if (
            (after.hidden && !before.hidden) ||
            (after.rejected && !before.rejected) ||
            (!after.saved && before.saved) ||
            (!after.thumbsUp && before.thumbsUp) ||
            (!after.boosted && before.boosted) ||
            (!after.read && before.read)
          ) {
            canUnhideSiblings = true;
          }
        }
        if (
          row.action !== 'read' &&
          row.action !== 'unread' &&
          row.action !== 'snooze' &&
          row.action !== 'unsnooze' &&
          row.action !== 'state_change'
        ) {
          hasExplicitUndoChange = true;
        } else if (
          row.action === 'state_change' &&
          (before.saved !== after.saved ||
            before.thumbsUp !== after.thumbsUp ||
            before.boosted !== after.boosted ||
            before.rejected !== after.rejected ||
            before.thumbsDown !== after.thumbsDown ||
            before.hidden !== after.hidden)
        ) {
          hasExplicitUndoChange = true;
        }
        if (before.rejected !== after.rejected)
          rejectionChanges.push(row.article_id);
        operationsByArticle.set(row.article_id, row.operation_id);
        restored.push(row.article_id);
        changedRestored.push(row.article_id);
      }

      batchUpdateArticles(pendingArticleRestores, now);

      for (
        let offset = 0;
        offset < autoHideArticlesToClear.length;
        offset += UPDATE_IN_CHUNK_SIZE
      ) {
        const chunk = autoHideArticlesToClear.slice(
          offset,
          offset + UPDATE_IN_CHUNK_SIZE,
        );
        db.prepare(
          `UPDATE user_interactions
           SET metadata = json_set(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at', ?,
             '$.undo_operation_id', ?
           )
           WHERE article_id IN (${chunk.map(() => '?').join(', ')})
             AND interaction_type = 'hide'
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 1
             AND json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.reason') = 'preference_model'
             AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0`,
        ).run(now, undoOperationId, ...chunk);
      }

      for (
        let offset = 0;
        offset < historyIdsToMarkUndone.length;
        offset += UPDATE_IN_CHUNK_SIZE
      ) {
        const chunk = historyIdsToMarkUndone.slice(
          offset,
          offset + UPDATE_IN_CHUNK_SIZE,
        );
        db.prepare(
          `UPDATE article_state_history
           SET undone_at = ?
           WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        ).run(now, ...chunk);
      }

      const undoneInteractions = markOperationInteractionsUndoneBatch(
        operationsByArticle,
        undoOperationId,
        now,
      );
      for (const key of undoneInteractions.reversedKeys) {
        reversedFeatures.add(key);
      }
      batchMarkOpenAutoHideUndone(
        unreadRestoredArticleIds,
        undoOperationId,
        now,
      );
      for (const key of restoreInteractionsUndoneByBatch(operationsByArticle)) {
        reversedFeatures.add(key);
      }

      for (const key of reconcileRejectionTraining(rejectionChanges)) {
        reversedFeatures.add(key);
      }

      if (changedRestored.length) {
        settlePendingAiMetadataIfIneligibleForArticles(
          changedRestored,
          now,
          db,
        );
        if (enqueueAiForEligibleArticles(changedRestored, { now }) > 0) {
          shouldWakePoller = true;
        }
        const shouldRefreshRanking =
          reversedFeatures.size > 0 ||
          hasExplicitUndoChange ||
          canUnhideSiblings;
        if (shouldRefreshRanking) {
          const undoMarkedUnread = pendingArticleRestores.some(
            (item) => !item.state.read,
          );
          const refresh = withScoreMutationContext(
            {
              db,
              reason: undoMarkedUnread ? 'unread' : 'reversal',
              triggerArticleId:
                changedRestored.length === 1 ? changedRestored[0] : null,
            },
            () =>
              refreshRankingAfterReversal({
                articleIds: changedRestored,
                changedFeatureKeys: [...reversedFeatures],
                visibleArticleIds:
                  typeof input === 'string'
                    ? undefined
                    : input.visibleArticleIds,
                includeFeedSiblings: hasExplicitUndoChange,
                ...(undoneInteractions.articleIds.length > 0
                  ? { feedSiblingArticleIds: undoneInteractions.articleIds }
                  : {}),
                preserveHiddenArticleIds,
                allowAutoHideReconcileUnhide: canUnhideSiblings,
                wakePoller: false,
              }),
          );
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      }
      serverRevision =
        restored.length > 0
          ? bumpServerStateRevision(db, now, rows[0].operation_id)
          : getServerStateRevision(db);
      return restored;
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  const postSnapshot = captureStateSnapshot(db, now);
  const serverStateAt = getServerStateWatermark();
  const restoredSet = new Set(restoredArticleIds);
  const conflicts = rows
    .filter((row) => row.undone_at === null && !restoredSet.has(row.article_id))
    .map((row) => row.article_id);

  return {
    operationId: rows[0].operation_id,
    idempotencyKey: rows[0].idempotency_key,
    alreadyUndone: false,
    previousServerStateAt,
    serverStateAt,
    previousServerRevision: preSnapshot.revision,
    serverRevision,
    stateLineageId: postSnapshot.stateLineageId,
    previousStateHistoryAnchor: preSnapshot.historyAnchor,
    stateHistoryAnchor: postSnapshot.historyAnchor,
    ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
    restoredArticleIds,
    conflicts: [...new Set(conflicts)],
  };
}

export function getArticleStateHistory(
  options: {
    articleId?: string;
    limit?: number;
  } = {},
): StateChange[] {
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit || 50)));
  const db = getDb();
  const rows = options.articleId
    ? db
        .prepare(
          `SELECT id, operation_id, idempotency_key, article_id, action,
                  before_state, after_state, created_at, undone_at
           FROM article_state_history WHERE article_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(options.articleId, limit)
    : db
        .prepare(
          `SELECT id, operation_id, idempotency_key, article_id, action,
                  before_state, after_state, created_at, undone_at
           FROM article_state_history
           ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(limit);
  return (rows as HistoryRow[]).map(mapHistoryRow);
}

export type UnreadCounts = {
  totalUnread: number;
  visibleUnread: number;
  hiddenUnread: number;
  savedUnread: number;
  rejectedUnread: number;
  feeds: Array<{
    feedId: string;
    feedTitle: string;
    category: string;
    unread: number;
    visibleUnread: number;
    hiddenUnread: number;
  }>;
};

export function getUnreadCounts(): UnreadCounts {
  const db = getDb();
  const now = Date.now();
  const totals = db
    .prepare(
      `
      SELECT
        COALESCE(SUM(CASE WHEN a.read = 0 THEN 1 ELSE 0 END), 0) AS total_unread,
        COALESCE(SUM(CASE WHEN a.read = 0 AND a.hidden = 0 THEN 1 ELSE 0 END), 0) AS visible_unread,
        COALESCE(SUM(CASE WHEN a.read = 0 AND a.hidden = 1 THEN 1 ELSE 0 END), 0) AS hidden_unread,
        COALESCE(SUM(CASE WHEN a.read = 0 AND a.saved = 1 THEN 1 ELSE 0 END), 0) AS saved_unread,
        COALESCE(SUM(CASE WHEN a.read = 0 AND (a.thumbs_down = 1 OR a.rejected = 1) THEN 1 ELSE 0 END), 0) AS rejected_unread
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE f.enabled = 1
        AND COALESCE(f.hide_globally, 0) = 0
        AND (f.snoozed_until IS NULL OR f.snoozed_until <= ?)
    `,
    )
    .get(now) as Record<string, number>;
  const feeds = db
    .prepare(
      `
      SELECT f.id AS feed_id, COALESCE(f.title, '') AS feed_title,
             COALESCE(f.category, '') AS category,
             COALESCE(SUM(CASE WHEN a.read = 0 THEN 1 ELSE 0 END), 0) AS unread,
             COALESCE(SUM(CASE WHEN a.read = 0 AND a.hidden = 0 THEN 1 ELSE 0 END), 0) AS visible_unread,
             COALESCE(SUM(CASE WHEN a.read = 0 AND a.hidden = 1 THEN 1 ELSE 0 END), 0) AS hidden_unread
      FROM feeds f LEFT JOIN articles a ON a.feed_id = f.id
      WHERE f.enabled = 1
      GROUP BY f.id, f.title, f.category
      HAVING unread > 0
      ORDER BY unread DESC, lower(feed_title) ASC
    `,
    )
    .all() as Array<Record<string, string | number>>;

  return {
    totalUnread: Number(totals.total_unread || 0),
    visibleUnread: Number(totals.visible_unread || 0),
    hiddenUnread: Number(totals.hidden_unread || 0),
    savedUnread: Number(totals.saved_unread || 0),
    rejectedUnread: Number(totals.rejected_unread || 0),
    feeds: feeds.map((feed) => ({
      feedId: String(feed.feed_id),
      feedTitle: String(feed.feed_title || ''),
      category: String(feed.category || ''),
      unread: Number(feed.unread || 0),
      visibleUnread: Number(feed.visible_unread || 0),
      hiddenUnread: Number(feed.hidden_unread || 0),
    })),
  };
}

export const HIDE_REASONS = [
  'preference_model',
  'filter_rule',
  'manual_hide',
  'rejected',
  'hide_on_open',
] as const;

export type HideReason = (typeof HIDE_REASONS)[number];

export const RECOVERY_REASON_FILTERS = [
  'actionable',
  'all',
  ...HIDE_REASONS,
] as const;

export type RecoveryReasonFilter = (typeof RECOVERY_REASON_FILTERS)[number];

export type RecoveryReasonCounts = {
  actionable: number;
  all: number;
  preference_model: number;
  filter_rule: number;
  manual_hide: number;
  rejected: number;
  hide_on_open: number;
};

export type RecoveryFeedOption = {
  id: string;
  title: string;
  enabled: boolean;
  count: number;
};

export const MAX_RECOVERY_SUMMARY_CHARS = 280;

function formatRecoverySummary(
  aiSummary: string | null | undefined,
  articleSummary: string | null | undefined,
): string | null {
  const plain =
    (aiSummary ? stripHtml(aiSummary) : '') ||
    (articleSummary ? stripHtml(articleSummary) : '');
  if (!plain) return null;
  if (plain.length <= MAX_RECOVERY_SUMMARY_CHARS) return plain;
  let prefix = plain.slice(0, MAX_RECOVERY_SUMMARY_CHARS - 1);
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    prefix = prefix.slice(0, -1);
  }
  return `${prefix.trimEnd()}…`;
}

export type RecoveryArticle = ArticleState & {
  id: string;
  title: string;
  url: string;
  externalUrl: string | null;
  commentsUrl: string | null;
  author: string | null;
  summary: string | null;
  feedId: string;
  feedTitle: string;
  hideReason: HideReason;
  matchedFeatures?: AutoHideAttributionFeature[];
  filterRuleMatch?: string | null;
  filterRuleType?: 'block' | 'keep' | null;
  filterRuleScope?: 'global' | 'feed' | null;
  stateChangedAt: number | null;
};

export type RecoveryCursorPageResult = {
  articles: RecoveryArticle[];
  nextCursor: string | null;
  reasonCounts?: RecoveryReasonCounts;
  feeds?: RecoveryFeedOption[];
};

export type RecoveryListResult = RecoveryCursorPageResult & {
  reasonCounts: RecoveryReasonCounts;
  feeds: RecoveryFeedOption[];
};

export type RecoveryListOptions = {
  limit?: number;
  cursor?: string;
  feedId?: string;
  q?: string;
  reason?: RecoveryReasonFilter;
  kind?: RecoveryKind;
  includeCounts?: boolean;
};

type RecoveryCursor = { timestamp: number; id: string };

function decodeRecoveryCursor(value: string): RecoveryCursor {
  try {
    const cursor = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    ) as RecoveryCursor;
    if (!Number.isFinite(cursor.timestamp) || !cursor.id)
      throw new Error('invalid');
    return cursor;
  } catch {
    throw new ArticleStateError('Invalid recovery cursor');
  }
}

export type RecoveryKind = 'all' | 'hidden' | 'rejected';

export function buildRecoveryHideReasonExpression(alias: string): string {
  const safeMeta =
    "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
  return `
    CASE
      WHEN ${alias}.rejected = 1 OR ${alias}.thumbs_down = 1 THEN 'rejected'
      WHEN COALESCE((
        SELECT ui.interaction_type
        FROM user_interactions ui
        WHERE ui.article_id = ${alias}.id
          AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
          AND (
            ui.interaction_type != 'hide'
            OR COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 0
          )
          AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
        ORDER BY ui.timestamp DESC, ui.rowid DESC
        LIMIT 1
      ), '') = 'hide' THEN 'manual_hide'
      ELSE COALESCE((
        SELECT CASE
          WHEN ui.interaction_type != 'hide' THEN 'manual_hide'
          WHEN json_extract(${safeMeta}, '$.reason') = 'preference_model' THEN 'preference_model'
          WHEN json_extract(${safeMeta}, '$.reason') = 'filter_rule' THEN 'filter_rule'
          ELSE 'hide_on_open'
        END
        FROM user_interactions ui
        WHERE ui.article_id = ${alias}.id
          AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
          AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
        ORDER BY ui.timestamp DESC, ui.rowid DESC
        LIMIT 1
      ), 'manual_hide')
    END
  `;
}

export function buildOptionalHideReasonExpression(alias: string): string {
  return `
    CASE
      WHEN COALESCE(${alias}.hidden, 0) = 0
        AND COALESCE(${alias}.rejected, 0) = 0
        AND COALESCE(${alias}.thumbs_down, 0) = 0
      THEN NULL
      ELSE (${buildRecoveryHideReasonExpression(alias)})
    END
  `;
}

function buildRecoveryReasonPredicate(
  alias: string,
  effectiveReason: RecoveryReasonFilter | null,
  kind?: RecoveryKind,
): { sql: string; params: Array<string | number> } {
  const prefix = alias ? `${alias}.` : '';
  if (effectiveReason === 'actionable') {
    return { sql: `${prefix}hide_reason != 'hide_on_open'`, params: [] };
  }
  if (effectiveReason && effectiveReason !== 'all') {
    return { sql: `${prefix}hide_reason = ?`, params: [effectiveReason] };
  }
  if (!effectiveReason && kind === 'hidden') {
    return { sql: `${prefix}hidden = 1`, params: [] };
  }
  if (!effectiveReason && kind === 'rejected') {
    return {
      sql: `(${prefix}rejected = 1 OR ${prefix}thumbs_down = 1)`,
      params: [],
    };
  }
  return { sql: '1 = 1', params: [] };
}

function buildRecoveryBaseRowCondition(
  alias: string,
  effectiveReason: RecoveryReasonFilter | null,
  kind?: RecoveryKind,
): string {
  const prefix = alias ? `${alias}.` : '';
  if (
    effectiveReason === 'rejected' ||
    (!effectiveReason && kind === 'rejected')
  ) {
    return `(${prefix}rejected = 1 OR ${prefix}thumbs_down = 1)`;
  }
  if (
    effectiveReason === 'preference_model' ||
    effectiveReason === 'filter_rule' ||
    effectiveReason === 'manual_hide' ||
    effectiveReason === 'hide_on_open'
  ) {
    return `(${prefix}hidden = 1 AND COALESCE(${prefix}rejected, 0) = 0 AND COALESCE(${prefix}thumbs_down, 0) = 0)`;
  }
  if (!effectiveReason && kind === 'hidden') {
    return `${prefix}hidden = 1`;
  }
  return `(${prefix}hidden = 1 OR ${prefix}rejected = 1 OR ${prefix}thumbs_down = 1)`;
}

export interface FilterRuleAttribution {
  matchedRule: string | null;
  ruleType: 'block' | 'keep' | null;
  ruleScope: 'global' | 'feed' | null;
}

export function resolveFilterRuleAttributionForArticles(
  db: ReturnType<typeof getDb>,
  articleIds: ReadonlyArray<string>,
): Map<string, FilterRuleAttribution> {
  const uniqueIds = Array.from(new Set(articleIds.filter(Boolean)));
  const filterRuleInfoByArticleId = new Map<string, FilterRuleAttribution>();
  if (uniqueIds.length === 0) {
    return filterRuleInfoByArticleId;
  }
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SELECT_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SELECT_IN_CHUNK_SIZE);
    const filterRows = db
      .prepare(
        `SELECT article_id, matched_rule, rule_type, rule_scope
         FROM (
           SELECT article_id,
                  json_extract(${safeMeta}, '$.matched_rule') AS matched_rule,
                  json_extract(${safeMeta}, '$.rule_type') AS rule_type,
                  json_extract(${safeMeta}, '$.rule_scope') AS rule_scope,
                  ROW_NUMBER() OVER (
                    PARTITION BY article_id
                    ORDER BY timestamp DESC, rowid DESC
                  ) AS rn
           FROM user_interactions
           WHERE article_id IN (${chunk.map(() => '?').join(', ')})
             AND interaction_type = 'hide'
             AND json_extract(${safeMeta}, '$.reason') = 'filter_rule'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
         )
         WHERE rn = 1`,
      )
      .all(...chunk) as Array<{
      article_id: string;
      matched_rule: string | null;
      rule_type: string | null;
      rule_scope: string | null;
    }>;
    for (const filterRow of filterRows) {
      const matchedRule =
        typeof filterRow.matched_rule === 'string' &&
        filterRow.matched_rule.trim()
          ? filterRow.matched_rule.trim()
          : null;
      const ruleType =
        filterRow.rule_type === 'block' || filterRow.rule_type === 'keep'
          ? filterRow.rule_type
          : null;
      const ruleScope =
        filterRow.rule_scope === 'global' || filterRow.rule_scope === 'feed'
          ? filterRow.rule_scope
          : null;
      filterRuleInfoByArticleId.set(filterRow.article_id, {
        matchedRule,
        ruleType,
        ruleScope,
      });
    }
  }
  return filterRuleInfoByArticleId;
}

export function listRecoveryArticles(
  options: Omit<RecoveryListOptions, 'includeCounts'> & {
    includeCounts: false;
  },
): RecoveryCursorPageResult;
export function listRecoveryArticles(
  options: RecoveryListOptions & {
    includeCounts: boolean;
  },
): RecoveryCursorPageResult;
export function listRecoveryArticles(
  options?: Omit<RecoveryListOptions, 'includeCounts'> & {
    includeCounts?: true;
  },
): RecoveryListResult;
export function listRecoveryArticles(
  options: RecoveryListOptions = {},
): RecoveryCursorPageResult {
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit || 25)));
  if (
    options.reason !== undefined &&
    !RECOVERY_REASON_FILTERS.includes(options.reason)
  ) {
    throw new ArticleStateError(
      `reason must be one of: ${RECOVERY_REASON_FILTERS.join(', ')}`,
    );
  }
  if (
    options.kind !== undefined &&
    !['all', 'hidden', 'rejected'].includes(options.kind)
  ) {
    throw new ArticleStateError('kind must be all, hidden, or rejected');
  }

  let parsedSearch: ParsedSearchQuery | null = null;
  let emptyMatch = false;
  if (options.q !== undefined && options.q.trim() !== '') {
    try {
      parsedSearch = parseSearchQuery(options.q);
    } catch (error: unknown) {
      if (error instanceof SearchQueryError) {
        if (error.message === EMPTY_SEARCH_QUERY_MESSAGE) {
          emptyMatch = true;
        } else {
          throw new ArticleStateError(error.message, 400);
        }
      } else {
        throw error;
      }
    }
  }

  const effectiveReason: RecoveryReasonFilter | null =
    options.reason ?? (options.kind ? null : 'actionable');
  const includeCounts = options.includeCounts !== false;

  const feedId = options.feedId?.trim() || undefined;
  const cursor = options.cursor
    ? decodeRecoveryCursor(options.cursor)
    : undefined;

  if (emptyMatch) {
    if (!includeCounts) {
      return { articles: [], nextCursor: null };
    }
    const db = getDb();
    const selectedFeedRows = feedId
      ? (db
          .prepare(
            `
            SELECT f.id, COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS title, f.enabled
            FROM feeds f
            WHERE f.id = ?
          `,
          )
          .all(feedId) as Array<{ id: string; title: string; enabled: number }>)
      : [];
    return {
      articles: [],
      nextCursor: null,
      reasonCounts: {
        actionable: 0,
        all: 0,
        preference_model: 0,
        filter_rule: 0,
        manual_hide: 0,
        rejected: 0,
        hide_on_open: 0,
      },
      feeds: selectedFeedRows.map((row) => ({
        id: row.id,
        title: row.title,
        enabled: Boolean(row.enabled),
        count: 0,
      })),
    };
  }

  const db = getDb();
  const searchClauses = parsedSearch
    ? appendSearchFilterClauses(parsedSearch, {
        constrainToVisibleStream: false,
      })
    : { searchJoin: '', whereParts: [], params: [], hasPositiveFts: false };

  let feeds: RecoveryFeedOption[] | undefined;
  let reasonCounts: RecoveryReasonCounts | undefined;

  if (includeCounts) {
    const queryWhereParts = [
      'a.cleared_at IS NULL',
      '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)',
      ...searchClauses.whereParts,
    ];
    const queryParams: Array<string | number> = [...searchClauses.params];

    const classifiedFacetCte = `
      WITH classified_query AS MATERIALIZED (
        SELECT a.id, a.feed_id,
               COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS option_feed_title,
               f.enabled AS feed_enabled,
               a.hidden, a.rejected, a.thumbs_down,
               ${buildRecoveryHideReasonExpression('a')} AS hide_reason
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        ${searchClauses.searchJoin}
        WHERE ${queryWhereParts.join(' AND ')}
      )
    `;

    const facetPredicate = buildRecoveryReasonPredicate(
      'c',
      effectiveReason,
      options.kind,
    );

    type FacetSummaryRow = {
      id: string;
      title: string;
      enabled: number;
      item_count: number;
      actionable: number;
      total_all: number;
      preference_model: number;
      filter_rule: number;
      manual_hide: number;
      rejected: number;
      hide_on_open: number;
    };

    const facetRows = (
      feedId
        ? db
            .prepare(
              `
              ${classifiedFacetCte}
              SELECT f.id, COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS title,
                     f.enabled,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND (${facetPredicate.sql}) THEN 1 ELSE 0 END), 0) AS item_count,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.hide_reason != 'hide_on_open' THEN 1 ELSE 0 END), 0) AS actionable,
                     COUNT(c.id) AS total_all,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.hide_reason = 'preference_model' THEN 1 ELSE 0 END), 0) AS preference_model,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.hide_reason = 'filter_rule' THEN 1 ELSE 0 END), 0) AS filter_rule,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.hide_reason = 'manual_hide' THEN 1 ELSE 0 END), 0) AS manual_hide,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.hide_reason = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
                     COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.hide_reason = 'hide_on_open' THEN 1 ELSE 0 END), 0) AS hide_on_open
              FROM feeds f
              LEFT JOIN classified_query c ON c.feed_id = f.id
              GROUP BY f.id, f.title, f.url, f.enabled
              HAVING COUNT(c.id) > 0 OR f.id = ?
              ORDER BY LOWER(COALESCE(NULLIF(TRIM(f.title), ''), f.url)) ASC, f.id ASC
            `,
            )
            .all(...queryParams, ...facetPredicate.params, feedId)
        : db
            .prepare(
              `
              ${classifiedFacetCte}
              SELECT c.feed_id AS id, c.option_feed_title AS title,
                     c.feed_enabled AS enabled,
                     COALESCE(SUM(CASE WHEN ${facetPredicate.sql} THEN 1 ELSE 0 END), 0) AS item_count,
                     COALESCE(SUM(CASE WHEN c.hide_reason != 'hide_on_open' THEN 1 ELSE 0 END), 0) AS actionable,
                     COUNT(*) AS total_all,
                     COALESCE(SUM(CASE WHEN c.hide_reason = 'preference_model' THEN 1 ELSE 0 END), 0) AS preference_model,
                     COALESCE(SUM(CASE WHEN c.hide_reason = 'filter_rule' THEN 1 ELSE 0 END), 0) AS filter_rule,
                     COALESCE(SUM(CASE WHEN c.hide_reason = 'manual_hide' THEN 1 ELSE 0 END), 0) AS manual_hide,
                     COALESCE(SUM(CASE WHEN c.hide_reason = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
                     COALESCE(SUM(CASE WHEN c.hide_reason = 'hide_on_open' THEN 1 ELSE 0 END), 0) AS hide_on_open
              FROM classified_query c
              GROUP BY c.feed_id, c.option_feed_title, c.feed_enabled
              ORDER BY LOWER(c.option_feed_title) ASC, c.feed_id ASC
            `,
            )
            .all(...queryParams, ...facetPredicate.params)
    ) as FacetSummaryRow[];

    feeds = facetRows.map((row) => ({
      id: row.id,
      title: row.title,
      enabled: Boolean(row.enabled),
      count: Number(row.item_count || 0),
    }));

    const relevantRows = feedId
      ? facetRows.filter((row) => row.id === feedId)
      : facetRows;

    reasonCounts = {
      actionable: 0,
      all: 0,
      preference_model: 0,
      filter_rule: 0,
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 0,
    };
    for (const row of relevantRows) {
      reasonCounts.actionable += Number(row.actionable || 0);
      reasonCounts.all += Number(row.total_all || 0);
      reasonCounts.preference_model += Number(row.preference_model || 0);
      reasonCounts.filter_rule += Number(row.filter_rule || 0);
      reasonCounts.manual_hide += Number(row.manual_hide || 0);
      reasonCounts.rejected += Number(row.rejected || 0);
      reasonCounts.hide_on_open += Number(row.hide_on_open || 0);
    }

    if (
      reasonCounts.all === 0 ||
      (effectiveReason && reasonCounts[effectiveReason] === 0)
    ) {
      return {
        articles: [],
        nextCursor: null,
        reasonCounts,
        feeds,
      };
    }
  }

  const stateChangedExpr = 'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';
  const baseRowCondition = buildRecoveryBaseRowCondition(
    'a',
    effectiveReason,
    options.kind,
  );
  const recoveryIndexPredicate =
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)';
  const rowWhereParts = [
    'a.cleared_at IS NULL',
    recoveryIndexPredicate,
    ...(baseRowCondition !== recoveryIndexPredicate ? [baseRowCondition] : []),
    ...searchClauses.whereParts,
  ];
  const rowParams: Array<string | number> = [...searchClauses.params];

  if (feedId) {
    rowWhereParts.push('a.feed_id = ?');
    rowParams.push(feedId);
  }

  if (cursor) {
    rowWhereParts.push(
      `${stateChangedExpr} <= ?`,
      `(${stateChangedExpr} < ? OR a.id < ?)`,
    );
    rowParams.push(cursor.timestamp, cursor.timestamp, cursor.id);
  }

  const needsPostClassificationFilter =
    effectiveReason === 'actionable' ||
    effectiveReason === 'preference_model' ||
    effectiveReason === 'filter_rule' ||
    effectiveReason === 'manual_hide' ||
    effectiveReason === 'hide_on_open';

  const outerReasonPredicate = needsPostClassificationFilter
    ? buildRecoveryReasonPredicate('', effectiveReason, options.kind)
    : { sql: '1 = 1', params: [] as Array<string | number> };

  const outerReasonWhere =
    outerReasonPredicate.sql !== '1 = 1'
      ? `WHERE ${outerReasonPredicate.sql}`
      : '';

  const rows = db
    .prepare(
      `
      WITH matched_recovery AS (
        SELECT id, title, url, external_url, comments_url, author, summary,
               feed_id, feed_title,
               read, read_at, saved, saved_at, hidden, hidden_at,
               thumbs_up, boosted, thumbs_down, rejected, rejected_at, state_version,
               state_changed_at, hide_reason
        FROM (
          SELECT a.id, a.title, a.url, a.external_url, a.comments_url,
                 a.author, a.summary, a.feed_id,
                 COALESCE(f.title, '') AS feed_title,
                 a.read, a.read_at, a.saved, a.saved_at, a.hidden, a.hidden_at,
                 a.thumbs_up, a.boosted, a.thumbs_down, a.rejected, a.rejected_at, a.state_version,
                 ${stateChangedExpr} AS state_changed_at,
                 (${buildRecoveryHideReasonExpression('a')}) AS hide_reason
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          ${searchClauses.searchJoin}
          WHERE ${rowWhereParts.join(' AND ')}
          ORDER BY ${stateChangedExpr} DESC, a.id DESC
          LIMIT -1 OFFSET 0
        )
        ${outerReasonWhere}
        LIMIT ?
      )
      SELECT r.id, r.title, r.url, r.external_url, r.comments_url,
             r.author, r.summary, am.summary AS ai_summary,
             r.feed_id, r.feed_title,
             r.read, r.read_at, r.saved, r.saved_at, r.hidden, r.hidden_at,
             r.thumbs_up, r.boosted, r.thumbs_down, r.rejected, r.rejected_at, r.state_version,
             r.state_changed_at, r.hide_reason
      FROM matched_recovery r
      LEFT JOIN article_ai_metadata am ON am.article_id = r.id AND am.analysis_status = 'ready'
    `,
    )
    .all(...rowParams, ...outerReasonPredicate.params, limit + 1) as Array<
    RawArticleState & {
      title: string;
      url: string;
      external_url: string | null;
      comments_url: string | null;
      author: string | null;
      summary: string | null;
      ai_summary: string | null;
      feed_id: string;
      feed_title: string;
      state_changed_at: number | null;
      hide_reason: HideReason;
    }
  >;
  const hasMore = rows.length > limit;
  const resultRows = hasMore ? rows.slice(0, limit) : rows;
  const autoHiddenIds = resultRows
    .filter((row) => row.hide_reason === 'preference_model')
    .map((row) => row.id);
  const attributionByArticleId =
    autoHiddenIds.length > 0
      ? resolveAutoHideAttributionForArticles(db, autoHiddenIds)
      : new Map<string, AutoHideAttributionFeature[]>();
  const filterRuleHiddenIds = resultRows
    .filter((row) => row.hide_reason === 'filter_rule')
    .map((row) => row.id);
  const filterRuleInfoByArticleId =
    filterRuleHiddenIds.length > 0
      ? resolveFilterRuleAttributionForArticles(db, filterRuleHiddenIds)
      : new Map<string, FilterRuleAttribution>();
  const articles: RecoveryArticle[] = resultRows.map((row) => {
    const plainAuthor = row.author ? stripHtml(row.author) : '';
    const matchedFeatures =
      row.hide_reason === 'preference_model'
        ? attributionByArticleId.get(row.id)
        : undefined;
    const filterRuleInfo =
      row.hide_reason === 'filter_rule'
        ? filterRuleInfoByArticleId.get(row.id)
        : undefined;
    return {
      id: row.id,
      title: row.title,
      url: row.url,
      externalUrl: row.external_url?.trim() || null,
      commentsUrl: row.comments_url?.trim() || null,
      author: plainAuthor || null,
      summary: formatRecoverySummary(row.ai_summary, row.summary),
      feedId: row.feed_id,
      feedTitle: row.feed_title,
      ...toState(row),
      hideReason: row.hide_reason,
      ...(matchedFeatures && matchedFeatures.length > 0
        ? { matchedFeatures }
        : {}),
      ...(filterRuleInfo?.matchedRule
        ? {
            filterRuleMatch: filterRuleInfo.matchedRule,
            ...(filterRuleInfo.ruleType
              ? { filterRuleType: filterRuleInfo.ruleType }
              : {}),
            ...(filterRuleInfo.ruleScope
              ? { filterRuleScope: filterRuleInfo.ruleScope }
              : {}),
          }
        : {}),
      stateChangedAt: row.state_changed_at,
    };
  });
  const last = resultRows.at(-1);
  const nextCursor =
    hasMore && last
      ? Buffer.from(
          JSON.stringify({
            timestamp:
              last.state_changed_at ?? last.hidden_at ?? last.rejected_at ?? 0,
            id: last.id,
          }),
        ).toString('base64url')
      : null;
  if (!includeCounts) {
    return { articles, nextCursor };
  }
  return {
    articles,
    nextCursor,
    reasonCounts: reasonCounts!,
    feeds: feeds!,
  };
}

export const SCOPED_MARK_READ_AGE_DAYS = [1, 7, 30] as const;
export type ScopedMarkReadOlderThanDays =
  (typeof SCOPED_MARK_READ_AGE_DAYS)[number];

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_RETURNED_AFFECTED_ARTICLE_IDS = 500;

export type ScopedMarkReadInput = {
  feedId?: string | null;
  category?: string | null;
  searchQuery?: string | null;
  savedSearchId?: string | null;
  olderThanDays?: number | null;
  snapshotAt?: number | null;
  dryRun?: boolean;
  idempotencyKey?: string;
  loadedArticleIds?: unknown;
  now?: number;
};

export type ScopedMarkReadResult = {
  operationId: string | null;
  idempotencyKey: string | null;
  idempotent: boolean;
  dryRun: boolean;
  matchingCount: number;
  markedCount: number;
  affectedArticleIds: string[];
  affectedArticleIdsTruncated: boolean;
  loadedAffectedArticleIds: string[];
  serverRevision: number;
  previousServerStateAt: number;
  serverStateAt: number;
};

function normalizeScopedLoadedIds(value: unknown): Set<string> | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new ArticleStateError('loadedArticleIds must be an array of strings');
  }
  const set = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed && trimmed.length <= 200) {
      set.add(trimmed);
    }
  }
  return set;
}

export function markArticlesReadByScope(
  input: ScopedMarkReadInput = {},
): ScopedMarkReadResult {
  let feedId: string | undefined;
  if (input.feedId !== undefined && input.feedId !== null) {
    if (typeof input.feedId !== 'string') {
      throw new ArticleStateError('feedId must be a string', 400);
    }
    const trimmed = input.feedId.trim();
    if (trimmed.length > 200) {
      throw new ArticleStateError('Invalid feedId', 400);
    }
    if (trimmed.length > 0) {
      feedId = trimmed;
    }
  }

  let category: string | undefined;
  if (input.category !== undefined && input.category !== null) {
    if (typeof input.category !== 'string') {
      throw new ArticleStateError('category must be a string', 400);
    }
    if (input.category.trim().length > 200) {
      throw new ArticleStateError('Invalid category', 400);
    }
    const normalized = normalizeCategory(input.category);
    if (normalized) {
      category = normalized;
    }
  }

  let searchQuery: string | undefined;
  if (input.searchQuery !== undefined && input.searchQuery !== null) {
    if (typeof input.searchQuery !== 'string') {
      throw new ArticleStateError('searchQuery must be a string', 400);
    }
    const trimmed = input.searchQuery.trim();
    if (!trimmed) {
      throw new ArticleStateError(EMPTY_SEARCH_QUERY_MESSAGE, 400);
    }
    if (trimmed.length > 2000) {
      throw new ArticleStateError(
        'searchQuery must be at most 2000 characters',
        400,
      );
    }
    searchQuery = trimmed;
  }

  let savedSearchId: string | undefined;
  if (input.savedSearchId !== undefined && input.savedSearchId !== null) {
    if (typeof input.savedSearchId !== 'string') {
      throw new ArticleStateError('savedSearchId must be a string', 400);
    }
    const trimmed = input.savedSearchId.trim();
    if (!trimmed || trimmed.length > 200) {
      throw new ArticleStateError('Invalid savedSearchId', 400);
    }
    savedSearchId = trimmed;
  }

  if (searchQuery && savedSearchId) {
    throw new ArticleStateError(
      'Cannot specify both searchQuery and savedSearchId',
      400,
    );
  }
  if ((searchQuery || savedSearchId) && (feedId || category)) {
    throw new ArticleStateError(
      'Cannot combine searchQuery or savedSearchId with feedId or category',
      400,
    );
  }

  let olderThanDays: ScopedMarkReadOlderThanDays | undefined;
  if (input.olderThanDays !== undefined && input.olderThanDays !== null) {
    if (
      typeof input.olderThanDays !== 'number' ||
      !SCOPED_MARK_READ_AGE_DAYS.includes(
        input.olderThanDays as ScopedMarkReadOlderThanDays,
      )
    ) {
      throw new ArticleStateError('olderThanDays must be 1, 7, or 30', 400);
    }
    olderThanDays = input.olderThanDays as ScopedMarkReadOlderThanDays;
  }

  let snapshotAt: number | undefined;
  if (input.snapshotAt !== undefined && input.snapshotAt !== null) {
    if (
      typeof input.snapshotAt !== 'number' ||
      !Number.isSafeInteger(input.snapshotAt) ||
      input.snapshotAt < 0
    ) {
      throw new ArticleStateError(
        'snapshotAt must be a non-negative integer timestamp',
        400,
      );
    }
    snapshotAt = input.snapshotAt;
  }

  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
    throw new ArticleStateError('dryRun must be a boolean', 400);
  }
  const dryRun = Boolean(input.dryRun);
  const loadedIdSet = normalizeScopedLoadedIds(input.loadedArticleIds);

  const db = getDb();
  const now =
    typeof input.now === 'number' && Number.isFinite(input.now)
      ? Math.floor(input.now)
      : Date.now();

  let fromSql = 'FROM articles a INNER JOIN feeds f ON f.id = a.feed_id';
  let whereParts: string[];
  let params: Array<string | number>;

  if (searchQuery || savedSearchId) {
    let resolvedQuery = searchQuery;
    if (savedSearchId) {
      const savedRow = db
        .prepare('SELECT query FROM saved_searches WHERE id = ?')
        .get(savedSearchId) as { query: string } | undefined;
      if (!savedRow) {
        throw new ArticleStateError('Saved search not found', 404);
      }
      resolvedQuery = savedRow.query;
    }

    let parsedSearch: ParsedSearchQuery;
    try {
      parsedSearch = parseSearchQuery(resolvedQuery ?? '');
    } catch (error: unknown) {
      if (error instanceof SearchQueryError) {
        throw new ArticleStateError(error.message, 400);
      }
      throw error;
    }

    const searchClauses = appendSearchFilterClauses(parsedSearch, {
      constrainToVisibleStream: true,
    });
    if (searchClauses.searchJoin) {
      fromSql = `${fromSql} ${searchClauses.searchJoin}`;
    }
    whereParts = [...searchClauses.whereParts, 'a.read = 0'];
    params = [...searchClauses.params];
    if (snapshotAt !== undefined) {
      whereParts.push('a.fetched_at <= ?');
      params.push(snapshotAt);
    }
  } else {
    const filter = buildGlobalStreamFilter({
      unreadOnly: true,
      feedId,
      category,
      snapshotAt,
    });
    whereParts = [filter.whereClause];
    params = [...filter.params];
  }

  if (olderThanDays !== undefined) {
    const cutoffMs = now - olderThanDays * MS_PER_DAY;
    whereParts.push(
      'CASE WHEN a.published_at IS NOT NULL THEN a.published_at ELSE a.fetched_at END <= ?',
    );
    params.push(cutoffMs);
  }
  const whereSql = whereParts.join(' AND ');

  if (dryRun) {
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         ${fromSql}
         WHERE ${whereSql}`,
      )
      .get(...params) as { count: number } | undefined;
    const serverStateAt = getServerStateWatermark();
    return {
      operationId: null,
      idempotencyKey: null,
      idempotent: false,
      dryRun: true,
      matchingCount: Number(countRow?.count ?? 0),
      markedCount: 0,
      affectedArticleIds: [],
      affectedArticleIdsTruncated: false,
      loadedAffectedArticleIds: [],
      serverRevision: getServerStateRevision(db),
      previousServerStateAt: serverStateAt,
      serverStateAt,
    };
  }

  const hasExplicitIdempotencyKey = Boolean(input.idempotencyKey?.trim());
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);

  if (hasExplicitIdempotencyKey) {
    const existingRows = db
      .prepare(
        `SELECT id, operation_id, idempotency_key, article_id, action,
                before_state, after_state, created_at, undone_at
         FROM article_state_history
         WHERE idempotency_key = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(idempotencyKey) as HistoryRow[];
    if (existingRows.length > 0) {
      if (existingRows.some((row) => row.action !== 'read')) {
        throw new ArticleStateError(
          'Idempotency key was already used for a different state action',
          409,
        );
      }
      const existingIds = existingRows.map((row) => row.article_id);
      const serverStateAt = getServerStateWatermark();
      return {
        operationId: existingRows[0].operation_id,
        idempotencyKey,
        idempotent: true,
        dryRun: false,
        matchingCount: existingIds.length,
        markedCount: existingIds.length,
        affectedArticleIds: existingIds.slice(
          0,
          MAX_RETURNED_AFFECTED_ARTICLE_IDS,
        ),
        affectedArticleIdsTruncated:
          existingIds.length > MAX_RETURNED_AFFECTED_ARTICLE_IDS,
        loadedAffectedArticleIds: loadedIdSet
          ? existingIds.filter((id) => loadedIdSet.has(id))
          : [],
        serverRevision: getServerStateRevision(db),
        previousServerStateAt: serverStateAt,
        serverStateAt,
      };
    }
  }

  const operationId = crypto.randomUUID();
  let previousServerStateAt = 0;
  let serverStateAt = 0;
  let serverRevision = 0;

  const changedIds = db
    .transaction(() => {
      previousServerStateAt = getServerStateWatermark();
      const matchingRows = db
        .prepare(
          `SELECT a.id, a.read, a.read_at, a.saved, a.saved_at, a.hidden, a.hidden_at,
                  a.thumbs_up, a.boosted, a.thumbs_down, a.rejected, a.rejected_at,
                  a.cleared_at, a.snoozed_until, a.state_version
           ${fromSql}
           WHERE ${whereSql}`,
        )
        .all(...params) as RawArticleState[];

      if (matchingRows.length === 0) {
        serverRevision = getServerStateRevision(db);
        serverStateAt = previousServerStateAt;
        return [] as string[];
      }

      const planned: Array<{
        articleId: string;
        before: ArticleState;
        next: ArticleState;
      }> = [];
      const pendingUpdates: ArticleStateUpdateRow[] = [];

      for (const row of matchingRows) {
        const before = toState(row);
        const next = stateAfterAction(before, 'read', now);
        if (sameState(before, next)) continue;
        planned.push({ articleId: row.id, before, next });
        pendingUpdates.push({
          id: row.id,
          state: next,
          clearedAt: next.clearedAt ?? null,
        });
      }

      if (planned.length === 0) {
        serverRevision = getServerStateRevision(db);
        serverStateAt = previousServerStateAt;
        return [] as string[];
      }

      const ids = planned.map((item) => item.articleId);
      batchUpdateArticles(pendingUpdates, now);

      const afterStates = getStatesMap(ids);
      const historyRows: HistoryInsertRow[] = planned.map((item) => {
        const after = afterStates.get(item.articleId) ?? {
          ...item.next,
          stateVersion: item.before.stateVersion + 1,
        };
        return {
          id: crypto.randomUUID(),
          operationId,
          idempotencyKey,
          articleId: item.articleId,
          action: 'read',
          beforeState: JSON.stringify(item.before),
          afterState: JSON.stringify(after),
          createdAt: now,
        };
      });
      batchInsertHistory(historyRows);
      settlePendingAiMetadataIfIneligibleForArticles(ids, now, db);

      serverRevision = bumpServerStateRevision(db, now);
      serverStateAt = getServerStateWatermark();
      return ids;
    })
    .immediate();

  if (changedIds.length > 0) {
    const inspected = inspectEnabledWebhooksForEvent('article.read');
    if (inspected.hasMatchingWebhook) {
      const payloadsById = buildArticleWebhookPayloadsBatch(changedIds, db);
      const webhookEvents: WebhookEvent[] = [];
      for (const articleId of changedIds) {
        const webhookPayload = payloadsById.get(articleId);
        if (webhookPayload) {
          webhookEvents.push({
            type: 'article.read',
            timestamp: now,
            payload: webhookPayload,
            idempotencyKey: `${operationId}:article.read:${articleId}`,
          });
        }
      }
      if (webhookEvents.length > 0) {
        if (
          'dispatchWebhookEventsBatch' in webhooksMod &&
          typeof webhooksMod.dispatchWebhookEventsBatch === 'function'
        ) {
          void webhooksMod.dispatchWebhookEventsBatch(webhookEvents);
        } else {
          for (const event of webhookEvents) {
            void webhooksMod.dispatchWebhookEvent(event);
          }
        }
      }
    }
  }

  return {
    operationId: changedIds.length > 0 ? operationId : null,
    idempotencyKey: changedIds.length > 0 ? idempotencyKey : null,
    idempotent: false,
    dryRun: false,
    matchingCount: changedIds.length,
    markedCount: changedIds.length,
    affectedArticleIds: changedIds.slice(0, MAX_RETURNED_AFFECTED_ARTICLE_IDS),
    affectedArticleIdsTruncated:
      changedIds.length > MAX_RETURNED_AFFECTED_ARTICLE_IDS,
    loadedAffectedArticleIds: loadedIdSet
      ? changedIds.filter((id) => loadedIdSet.has(id))
      : [],
    serverRevision,
    previousServerStateAt,
    serverStateAt,
  };
}

export type ExpireAgingUnreadResult = {
  expiredCount: number;
  affectedArticleIds: string[];
  serverRevision: number;
};

const AUTO_EXPIRE_MS_PER_DAY = 86_400_000;
const AUTO_EXPIRE_FEED_CHUNK_SIZE = 300;

export type EnforceUnreadCapResult = ExpireAgingUnreadResult;

function applyAutoExpireReadRows(
  matchingRows: RawArticleState[],
  idempotencyPrefix: string,
  now: number,
  db: Database.Database,
): { changedIds: string[]; serverRevision: number } {
  if (matchingRows.length === 0) {
    return {
      changedIds: [],
      serverRevision: getServerStateRevision(db),
    };
  }

  const operationId = crypto.randomUUID();
  const idempotencyKey = `${idempotencyPrefix}:${operationId}`;

  const planned: Array<{
    articleId: string;
    before: ArticleState;
    next: ArticleState;
  }> = [];
  const pendingUpdates: ArticleStateUpdateRow[] = [];

  for (const row of matchingRows) {
    const before = toState(row);
    const next = stateAfterAction(before, 'read', now);
    if (sameState(before, next)) continue;
    planned.push({ articleId: row.id, before, next });
    pendingUpdates.push({
      id: row.id,
      state: next,
      clearedAt: next.clearedAt ?? null,
    });
  }

  if (planned.length === 0) {
    return {
      changedIds: [],
      serverRevision: getServerStateRevision(db),
    };
  }

  const ids = planned.map((item) => item.articleId);
  batchUpdateArticles(pendingUpdates, now, db);

  const afterStates = getStatesMap(ids, db);
  const historyRows: HistoryInsertRow[] = planned.map((item) => {
    const after = afterStates.get(item.articleId) ?? {
      ...item.next,
      stateVersion: item.before.stateVersion + 1,
    };
    return {
      id: crypto.randomUUID(),
      operationId,
      idempotencyKey,
      articleId: item.articleId,
      action: 'read',
      beforeState: JSON.stringify(item.before),
      afterState: JSON.stringify(after),
      createdAt: now,
    };
  });
  batchInsertHistory(historyRows, db);
  cancelQueuedBackgroundWorkForArticles(ids, db);
  settlePendingAiMetadataIfIneligibleForArticles(ids, now, db);

  const serverRevision = bumpServerStateRevision(db, now);
  return { changedIds: ids, serverRevision };
}

export function expireAgingUnreadArticles(
  now = Date.now(),
  db: Database.Database = getDb(),
): ExpireAgingUnreadResult {
  const result = db
    .transaction(() => {
      const globalDays = getGlobalAutoMarkReadDays(db);
      const feedRows = db
        .prepare('SELECT id, auto_mark_read_days FROM feeds')
        .all() as Array<{ id: string; auto_mark_read_days: number | null }>;

      const eligibleFeedCutoffs: Array<{ feedId: string; cutoff: number }> = [];
      for (const feed of feedRows) {
        const effectiveDays = resolveEffectiveAutoMarkReadDays(
          feed.auto_mark_read_days,
          globalDays,
        );
        if (effectiveDays > 0) {
          eligibleFeedCutoffs.push({
            feedId: feed.id,
            cutoff: now - effectiveDays * AUTO_EXPIRE_MS_PER_DAY,
          });
        }
      }

      if (eligibleFeedCutoffs.length === 0) {
        return {
          changedIds: [] as string[],
          serverRevision: getServerStateRevision(db),
        };
      }

      const matchingRows: RawArticleState[] = [];
      for (
        let offset = 0;
        offset < eligibleFeedCutoffs.length;
        offset += AUTO_EXPIRE_FEED_CHUNK_SIZE
      ) {
        const chunk = eligibleFeedCutoffs.slice(
          offset,
          offset + AUTO_EXPIRE_FEED_CHUNK_SIZE,
        );
        const valuesSql = chunk.map(() => '(?, ?)').join(', ');
        const params: Array<string | number> = [];
        for (const item of chunk) {
          params.push(item.feedId, item.cutoff);
        }
        params.push(now);
        const chunkRows = db
          .prepare(
            `WITH feed_cutoffs(feed_id, cutoff) AS (
               VALUES ${valuesSql}
             )
             SELECT a.id, a.read, a.read_at, a.saved, a.saved_at, a.hidden, a.hidden_at,
                    a.thumbs_up, a.boosted, a.thumbs_down, a.rejected, a.rejected_at,
                    a.cleared_at, a.snoozed_until, a.state_version
             FROM articles a
             INNER JOIN feed_cutoffs fc ON fc.feed_id = a.feed_id
             WHERE a.read = 0
               AND COALESCE(a.saved, 0) = 0
               AND a.cleared_at IS NULL
               AND a.hidden = 0
               AND a.thumbs_down = 0
               AND COALESCE(a.rejected, 0) = 0
               AND (a.snoozed_until IS NULL OR a.snoozed_until <= ?)
               AND COALESCE(a.published_at, a.fetched_at) <= fc.cutoff`,
          )
          .all(...params) as RawArticleState[];
        matchingRows.push(...chunkRows);
      }

      return applyAutoExpireReadRows(matchingRows, 'auto-expire', now, db);
    })
    .immediate();

  return {
    expiredCount: result.changedIds.length,
    affectedArticleIds: result.changedIds,
    serverRevision: result.serverRevision,
  };
}

function selectExcessUnreadRowsForFeed(
  feedId: string,
  cap: number,
  now: number,
  db: Database.Database,
): RawArticleState[] {
  return db
    .prepare(
      `SELECT a.id, a.read, a.read_at, a.saved, a.saved_at, a.hidden, a.hidden_at,
              a.thumbs_up, a.boosted, a.thumbs_down, a.rejected, a.rejected_at,
              a.cleared_at, a.snoozed_until, a.state_version
       FROM articles a
       WHERE a.feed_id = ?
         AND a.read = 0
         AND COALESCE(a.saved, 0) = 0
         AND a.cleared_at IS NULL
         AND a.hidden = 0
         AND a.thumbs_down = 0
         AND COALESCE(a.rejected, 0) = 0
         AND (a.snoozed_until IS NULL OR a.snoozed_until <= ?)
         AND COALESCE(a.boosted, 0) = 0
         AND COALESCE(a.thumbs_up, 0) = 0
       ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC
       LIMIT -1 OFFSET ?`,
    )
    .all(feedId, now, cap) as RawArticleState[];
}

export function enforceFeedUnreadCap(
  feedId: string,
  now = Date.now(),
  db: Database.Database = getDb(),
): EnforceUnreadCapResult {
  const result = db
    .transaction(() => {
      const feed = db
        .prepare('SELECT max_unread_items FROM feeds WHERE id = ?')
        .get(feedId) as { max_unread_items: number | null } | undefined;

      const cap =
        typeof feed?.max_unread_items === 'number' &&
        Number.isInteger(feed.max_unread_items) &&
        feed.max_unread_items > 0
          ? feed.max_unread_items
          : 0;

      if (cap <= 0) {
        return {
          changedIds: [] as string[],
          serverRevision: getServerStateRevision(db),
        };
      }

      const matchingRows = selectExcessUnreadRowsForFeed(feedId, cap, now, db);
      return applyAutoExpireReadRows(matchingRows, 'unread-cap', now, db);
    })
    .immediate();

  return {
    expiredCount: result.changedIds.length,
    affectedArticleIds: result.changedIds,
    serverRevision: result.serverRevision,
  };
}

export function enforceAllFeedUnreadCaps(
  now = Date.now(),
  db: Database.Database = getDb(),
): EnforceUnreadCapResult {
  const result = db
    .transaction(() => {
      const cappedFeeds = db
        .prepare(
          `SELECT id, max_unread_items
           FROM feeds
           WHERE max_unread_items IS NOT NULL AND max_unread_items > 0`,
        )
        .all() as Array<{ id: string; max_unread_items: number }>;

      if (cappedFeeds.length === 0) {
        return {
          changedIds: [] as string[],
          serverRevision: getServerStateRevision(db),
        };
      }

      const matchingRows: RawArticleState[] = [];
      for (const feed of cappedFeeds) {
        if (!Number.isInteger(feed.max_unread_items)) continue;
        matchingRows.push(
          ...selectExcessUnreadRowsForFeed(
            feed.id,
            feed.max_unread_items,
            now,
            db,
          ),
        );
      }

      return applyAutoExpireReadRows(matchingRows, 'unread-cap', now, db);
    })
    .immediate();

  return {
    expiredCount: result.changedIds.length,
    affectedArticleIds: result.changedIds,
    serverRevision: result.serverRevision,
  };
}
