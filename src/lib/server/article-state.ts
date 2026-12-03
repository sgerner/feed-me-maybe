import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  refreshRankingAfterFeedback,
  refreshRankingAfterProfileMutations,
  refreshRankingAfterReversal,
} from '#lib/server/ranking-freshness.ts';
import {
  getActivelyHiddenArticleIds,
  getArticleHideReasonsMap,
  getExplicitlyHiddenArticleIds,
  restorePreferenceMemoryDeltasBatch,
  reversePreferenceMemoryDeltasBatch,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import {
  normalizeFtsSearchQuery,
  SearchQueryError,
} from '#lib/server/search.ts';
import { dispatchWebhookEvent } from '#lib/server/webhooks.ts';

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
  changes: StateChange[];
};

export type UndoResult = {
  operationId: string;
  idempotencyKey: string;
  alreadyUndone: boolean;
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
      return !before.read && after.read;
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
         AND COALESCE(json_extract(${safeMeta}, '$.reason'), '') != 'preference_model'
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
  interactionIds: string[],
  undoOperationId: string,
  now: number,
): void {
  if (!interactionIds.length) return;
  const db = getDb();
  for (
    let offset = 0;
    offset < interactionIds.length;
    offset += UPDATE_IN_CHUNK_SIZE
  ) {
    const chunk = interactionIds.slice(offset, offset + UPDATE_IN_CHUNK_SIZE);
    db.prepare(
      `UPDATE user_interactions
       SET metadata = json_set(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.undone_at', ?, '$.undo_operation_id', ?
       )
       WHERE id IN (${chunk.map(() => '?').join(', ')})`,
    ).run(now, undoOperationId, ...chunk);
  }
}

const EXPLICIT_PREFERENCE_INTERACTION_TYPES = new Set<string>([
  'hide',
  'thumbs_down',
  'save',
  'thumbs_up',
  'boost',
]);

function reverseSupersededInteractionsBatch(
  supersededByArticle: Map<string, ReversibleAction[]>,
  undoOperationId: string,
  now: number,
): {
  undoneOperations: Map<string, string[]>;
  reversedFeatures: Set<string>;
  reversedExplicitPreference: boolean;
  reversedExplicitNegative: boolean;
} {
  const undoneOperations = new Map<string, string[]>();
  const reversedFeatures = new Set<string>();
  if (supersededByArticle.size === 0) {
    return {
      undoneOperations,
      reversedFeatures,
      reversedExplicitPreference: false,
      reversedExplicitNegative: false,
    };
  }

  const targetArticleIds = [...supersededByArticle.keys()];
  const allActions = [
    ...new Set([...supersededByArticle.values()].flat()),
  ] as ReversibleAction[];
  if (!allActions.length) {
    return {
      undoneOperations,
      reversedFeatures,
      reversedExplicitPreference: false,
      reversedExplicitNegative: false,
    };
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
        event.hide_reason === 'preference_model';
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

  let reversedExplicitPreference = false;
  let reversedExplicitNegative = false;
  if (eventsToReverse.length > 0) {
    const deltaEvents: Array<{ deltas: unknown; timestamp: number }> = [];
    for (const event of eventsToReverse) {
      const metadata = parseInteractionMetadata(event.metadata);
      if (Boolean(metadata.auto) || Boolean(metadata.training_reset_at)) {
        continue;
      }
      if (EXPLICIT_PREFERENCE_INTERACTION_TYPES.has(event.interaction_type)) {
        reversedExplicitPreference = true;
      }
      if (
        event.interaction_type === 'hide' ||
        event.interaction_type === 'thumbs_down'
      ) {
        reversedExplicitNegative = true;
      }
      deltaEvents.push({
        deltas: metadata.preference_deltas,
        timestamp: Number(event.timestamp),
      });
    }
    if (deltaEvents.length > 0) {
      for (const key of reversePreferenceMemoryDeltasBatch(deltaEvents)) {
        reversedFeatures.add(key);
      }
    }
    batchMarkInteractionsUndone(
      eventsToReverse.map((event) => event.id),
      undoOperationId,
      now,
    );
  }

  return {
    undoneOperations,
    reversedFeatures,
    reversedExplicitPreference,
    reversedExplicitNegative,
  };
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
    stateVersion: Number(row.state_version || 0),
  };
}

function getStatesMap(articleIds: string[]): Map<string, ArticleState> {
  const result = new Map<string, ArticleState>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;
  const db = getDb();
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
               thumbs_up, boosted, thumbs_down, rejected, rejected_at, state_version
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
             thumbs_up, boosted, thumbs_down, rejected, rejected_at, state_version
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
    a.rejectedAt === b.rejectedAt
  );
}

function stateAfterAction(
  before: ArticleState,
  action: HistoryAction,
  now: number,
  patch: ArticleStatePatch = {},
  options: { keepHiddenOnThumbsUp?: boolean } = {},
): ArticleState {
  const after = { ...before };
  switch (action) {
    case 'read':
      after.read = true;
      after.readAt ??= now;
      break;
    case 'unread':
      after.read = false;
      after.readAt = null;
      break;
    case 'save':
      after.saved = true;
      after.savedAt ??= now;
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

function existingMutation(
  idempotencyKey: string,
  action: HistoryAction,
): StateMutationResult | null {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, operation_id, idempotency_key, article_id, action,
              before_state, after_state, created_at, undone_at
       FROM article_state_history
       WHERE idempotency_key = ? ORDER BY created_at ASC, id ASC`,
    )
    .all(idempotencyKey) as HistoryRow[];
  if (rows.length === 0) return null;
  if (rows.some((row) => row.action !== action)) {
    throw new ArticleStateError(
      'Idempotency key was already used for a different state action',
      409,
    );
  }
  return {
    operationId: rows[0].operation_id,
    idempotencyKey,
    idempotent: true,
    changes: rows.map(mapHistoryRow),
  };
}

type ArticleStateMutationInput = {
  articleIds: string[];
  action: ArticleStateAction;
  idempotencyKey?: string;
  visibleArticleIds?: unknown;
  queuedAt?: number;
  expectedStateVersion?: number;
};

type ArticleStateDomain = 'read' | 'save' | 'hide' | 'thumbs_up' | 'reject';

const DOMAIN_INTERACTION_TYPES: Record<ArticleStateDomain, readonly string[]> =
  {
    read: ['read', 'unread'],
    save: ['save', 'unsave'],
    hide: ['hide', 'unhide', 'unreject', 'restore', 'thumbs_down', 'boost'],
    thumbs_up: ['thumbs_up', 'unthumbs_up', 'boost', 'thumbs_down'],
    reject: ['thumbs_down', 'unreject', 'unhide', 'restore', 'boost'],
  };

function domainsForAction(
  action: HistoryAction,
  patch: ArticleStatePatch = {},
): Set<ArticleStateDomain> {
  switch (action) {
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
): Map<string, number> {
  const latestById = new Map<string, number>();
  const targetDomains = domainsForAction(action, patch);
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
      targetDomains.has('read') ||
      targetDomains.has('hide') ||
      targetDomains.has('save')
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

type ArticleStateUpdateRow = {
  id: string;
  state: ArticleState;
  clearClearedAt: number;
};

function batchUpdateArticles(
  updates: ArticleStateUpdateRow[],
  now: number,
): void {
  if (!updates.length) return;
  const db = getDb();
  for (
    let offset = 0;
    offset < updates.length;
    offset += ARTICLE_UPDATE_CHUNK_SIZE
  ) {
    const chunk = updates.slice(offset, offset + ARTICLE_UPDATE_CHUNK_SIZE);
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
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
        item.clearClearedAt,
      );
    }
    params.push(now);
    db.prepare(
      `WITH state_updates(
         id, read, read_at, saved, saved_at, hidden, hidden_at,
         thumbs_up, boosted, thumbs_down, rejected, rejected_at, clear_cleared_at
       ) AS (
         VALUES ${valuesSql}
       )
       UPDATE articles SET
         read = state_updates.read,
         read_at = state_updates.read_at,
         saved = state_updates.saved,
         saved_at = state_updates.saved_at,
         hidden = state_updates.hidden,
         hidden_at = state_updates.hidden_at,
         thumbs_up = state_updates.thumbs_up,
         boosted = state_updates.boosted,
         thumbs_down = state_updates.thumbs_down,
         rejected = state_updates.rejected,
         rejected_at = state_updates.rejected_at,
         cleared_at = CASE WHEN state_updates.clear_cleared_at = 1 THEN NULL ELSE articles.cleared_at END,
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

function batchInsertHistory(rows: HistoryInsertRow[]): void {
  if (!rows.length) return;
  const db = getDb();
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

function hasEnabledWebhookForEvent(eventType: string): boolean {
  const rows = getDb()
    .prepare('SELECT events FROM webhooks WHERE enabled = 1')
    .all() as Array<{ events: string }>;
  return rows.some((row) => {
    try {
      const parsed: unknown = JSON.parse(row.events);
      return (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every(
          (event) =>
            typeof event === 'string' && ALLOWED_WEBHOOK_EVENTS.has(event),
        ) &&
        parsed.includes(eventType)
      );
    } catch {
      return false;
    }
  });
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
  },
): StateMutationResult;
export function applyArticleState(
  inputOrArticleIds: ArticleStateMutationInput | string[],
  patch: ArticleStatePatch = {},
  options: {
    action?: string;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
  } = {},
): StateMutationResult {
  const input: {
    articleIds: string[];
    action: HistoryAction;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
    queuedAt?: number;
    expectedStateVersion?: number;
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
        patch,
      }
    : inputOrArticleIds;

  if (
    input.action !== 'state_change' &&
    !ARTICLE_STATE_ACTIONS.includes(input.action)
  ) {
    throw new ArticleStateError('Unsupported article state action');
  }
  const articleIds = normalizeArticleIds(input.articleIds);
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const replay = existingMutation(idempotencyKey, input.action);
  if (replay) return replay;

  const db = getDb();
  const operationId = crypto.randomUUID();
  const now = Date.now();
  const stateTimestamp =
    input.queuedAt !== undefined && Number.isFinite(input.queuedAt)
      ? Math.min(now, input.queuedAt)
      : now;
  let shouldWakePoller = false;
  const changes = db
    .transaction(() => {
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

      if (input.queuedAt !== undefined && Number.isFinite(input.queuedAt)) {
        const latestMap = latestServerStateMutationMap(
          articleIds,
          input.action,
          input.patch,
        );
        for (const articleId of articleIds) {
          if ((latestMap.get(articleId) || 0) > input.queuedAt) {
            throw new ArticleStateError(
              'Article state changed more recently on the server',
              409,
            );
          }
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
          { keepHiddenOnThumbsUp },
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
        const changed = !sameState(before, next);
        return { articleId, before, next, changed, clearingOpenHide };
      });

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
          clearClearedAt:
            !item.next.hidden || input.action === 'reject' ? 1 : 0,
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
        output.push({
          articleId: item.articleId,
          action: input.action,
          changed: !sameState(item.before, after),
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
          supersededByArticle.set(change.articleId, superseded);
        }
      }
      const {
        undoneOperations,
        reversedFeatures,
        reversedExplicitPreference,
        reversedExplicitNegative,
      } = reverseSupersededInteractionsBatch(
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
              input.action === 'hide'
            ? input.action
            : null;
      if (feedbackType) {
        const changedArticleIds = output
          .filter((change) => change.changed)
          .map((change) => change.articleId);
        if (changedArticleIds.length) {
          // Keep preference learning and its durable refresh marker atomic with
          // the idempotent state mutation, so a replay can never lose the vote.
          const refresh = refreshRankingAfterFeedback({
            articleIds: changedArticleIds,
            type: feedbackType,
            visibleArticleIds: input.visibleArticleIds,
            operationId,
            idempotencyKey,
            queuedAt: input.queuedAt,
            extraFeatureKeys: [...reversedFeatures],
            includeFeedSiblings: true,
            preserveHiddenArticleIds,
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      } else if (input.action === 'read') {
        const changedItems = output.filter((change) => change.changed);
        if (changedItems.length) {
          const changedArticleIds = changedItems.map(
            (change) => change.articleId,
          );
          const { deltasByItem } = updatePreferenceMemoryFromInteractions(
            changedArticleIds.map((articleId) => ({
              articleId,
              type: 'read' as const,
            })),
          );
          batchInsertInteractions(
            changedItems.map((change, idx) => ({
              id: crypto.randomUUID(),
              articleId: change.articleId,
              interactionType: 'read',
              timestamp: now,
              metadata: interactionMetadata(operationId, idempotencyKey, {
                ...(input.queuedAt !== undefined
                  ? { queued_at: input.queuedAt }
                  : {}),
                preference_deltas: deltasByItem[idx] || [],
              }),
            })),
          );
          const refresh = refreshRankingAfterProfileMutations(
            changedArticleIds,
            {
              wakePoller: false,
            },
          );
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      } else if (input.action === 'unread') {
        const changedItems = output.filter((change) => change.changed);
        if (changedItems.length) {
          const changedArticleIds = changedItems.map(
            (change) => change.articleId,
          );
          batchInsertInteractions(
            changedItems.map((change) => ({
              id: crypto.randomUUID(),
              articleId: change.articleId,
              interactionType: 'unread',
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
          const refresh = refreshRankingAfterProfileMutations(
            changedArticleIds,
            {
              wakePoller: false,
            },
          );
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      } else if (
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
          const clearedRejected = changedItems.some(
            (change) => change.before.rejected || change.before.thumbsDown,
          );
          const hasExplicitReversal =
            input.action === 'unsave' ||
            input.action === 'unreject' ||
            input.action === 'unthumbs_up' ||
            reversedExplicitPreference ||
            clearedRejected;
          if (hasExplicitReversal) {
            const refresh = refreshRankingAfterReversal({
              articleIds: changedArticleIds,
              changedFeatureKeys: [...reversedFeatures],
              visibleArticleIds: input.visibleArticleIds,
              includeFeedSiblings: true,
              preserveHiddenArticleIds,
              allowAutoHideReconcileUnhide:
                reversedExplicitNegative || clearedRejected,
              wakePoller: false,
            });
            shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
          } else {
            const refresh = refreshRankingAfterProfileMutations(
              changedArticleIds,
              {
                wakePoller: false,
              },
            );
            shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
          }
        }
      } else if (input.action === 'state_change') {
        const changedItems = output.filter((change) => change.changed);
        if (changedItems.length) {
          const changedArticleIds = changedItems.map(
            (change) => change.articleId,
          );
          const patchSuperseded = new Map<string, ReversibleAction[]>();
          let hasExplicitFlagPatch = false;
          let clearedRejectedPatch = false;
          for (const change of changedItems) {
            if (
              change.before.saved !== change.after.saved ||
              change.before.rejected !== change.after.rejected ||
              change.before.thumbsDown !== change.after.thumbsDown ||
              change.before.thumbsUp !== change.after.thumbsUp ||
              change.before.boosted !== change.after.boosted ||
              (!change.before.hidden && change.after.hidden)
            ) {
              hasExplicitFlagPatch = true;
            }
            if (
              (change.before.rejected && !change.after.rejected) ||
              (change.before.thumbsDown && !change.after.thumbsDown)
            ) {
              clearedRejectedPatch = true;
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
          if (
            hasExplicitFlagPatch ||
            patchReversal.reversedExplicitPreference
          ) {
            const refresh = refreshRankingAfterReversal({
              articleIds: changedArticleIds,
              changedFeatureKeys: [...reversedFeatures],
              visibleArticleIds: input.visibleArticleIds,
              includeFeedSiblings: true,
              preserveHiddenArticleIds,
              allowAutoHideReconcileUnhide:
                patchReversal.reversedExplicitNegative || clearedRejectedPatch,
              wakePoller: false,
            });
            shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
          } else {
            const refresh = refreshRankingAfterProfileMutations(
              changedArticleIds,
              {
                wakePoller: false,
              },
            );
            shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
          }
        }
      }
      return output;
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  const webhookEventType =
    input.action === 'read'
      ? 'article.read'
      : input.action === 'save'
        ? 'article.saved'
        : input.action === 'thumbs_up' || input.action === 'boost'
          ? 'article.thumbs_up'
          : null;
  if (webhookEventType) {
    const webhookArticleIds = changes
      .filter(
        (change) =>
          change.changed &&
          ((input.action !== 'thumbs_up' && input.action !== 'boost') ||
            change.after.thumbsUp),
      )
      .map((change) => change.articleId);
    if (
      webhookArticleIds.length > 0 &&
      hasEnabledWebhookForEvent(webhookEventType)
    ) {
      const articlesById = new Map<string, Record<string, unknown>>();
      for (
        let offset = 0;
        offset < webhookArticleIds.length;
        offset += SELECT_IN_CHUNK_SIZE
      ) {
        const chunk = webhookArticleIds.slice(
          offset,
          offset + SELECT_IN_CHUNK_SIZE,
        );
        const rows = db
          .prepare(
            `SELECT * FROM articles WHERE id IN (${chunk.map(() => '?').join(', ')})`,
          )
          .all(...chunk) as Array<Record<string, unknown>>;
        for (const row of rows) {
          if (typeof row.id === 'string') {
            articlesById.set(row.id, row);
          }
        }
      }
      for (const articleId of webhookArticleIds) {
        const article = articlesById.get(articleId);
        if (article) {
          dispatchWebhookEvent({
            type: webhookEventType,
            timestamp: now,
            payload: { article },
          });
        }
      }
    }
  }
  return { operationId, idempotencyKey, idempotent: false, changes };
}

function markOperationInteractionsUndoneBatch(
  operationsByArticle: Map<string, string>,
  undoOperationId: string,
  now: number,
): {
  reversedFeatureKeys: string[];
  undoneExplicitPreference: boolean;
  undoneExplicitNegative: boolean;
} {
  if (operationsByArticle.size === 0) {
    return {
      reversedFeatureKeys: [],
      undoneExplicitPreference: false,
      undoneExplicitNegative: false,
    };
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
                COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) AS is_auto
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

  if (!matchedEvents.length) {
    return {
      reversedFeatureKeys: [],
      undoneExplicitPreference: false,
      undoneExplicitNegative: false,
    };
  }

  const deltaEvents: Array<{ deltas: unknown; timestamp: number }> = [];
  let undoneExplicitPreference = false;
  let undoneExplicitNegative = false;
  for (const event of matchedEvents) {
    const metadata = parseInteractionMetadata(event.metadata);
    if (Boolean(metadata.auto) || Boolean(metadata.training_reset_at)) {
      continue;
    }
    if (EXPLICIT_PREFERENCE_INTERACTION_TYPES.has(event.interaction_type)) {
      undoneExplicitPreference = true;
    }
    if (
      event.interaction_type === 'hide' ||
      event.interaction_type === 'thumbs_down'
    ) {
      undoneExplicitNegative = true;
    }
    deltaEvents.push({
      deltas: metadata.preference_deltas,
      timestamp: Number(event.timestamp),
    });
  }
  const reversedFeatureKeys =
    deltaEvents.length > 0
      ? reversePreferenceMemoryDeltasBatch(deltaEvents)
      : [];
  batchMarkInteractionsUndone(
    matchedEvents.map((event) => event.id),
    undoOperationId,
    now,
  );
  return {
    reversedFeatureKeys,
    undoneExplicitPreference,
    undoneExplicitNegative,
  };
}

function restoreInteractionsUndoneByBatch(
  operationsByArticle: Map<string, string>,
): {
  changedFeatureKeys: string[];
  restoredExplicitPreference: boolean;
} {
  if (operationsByArticle.size === 0) {
    return { changedFeatureKeys: [], restoredExplicitPreference: false };
  }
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

  if (!matchedRows.length) {
    return { changedFeatureKeys: [], restoredExplicitPreference: false };
  }

  const reversibleTypes = new Set<InteractionType>([
    'hide',
    'thumbs_down',
    'save',
    'read',
    'open',
    'thumbs_up',
    'boost',
  ]);
  const parsedMetadataByIndex = matchedRows.map((row) =>
    parseInteractionMetadata(row.metadata),
  );
  const learnableIndices: number[] = [];
  const restorableEvents: Array<{ deltas: unknown; timestamp: number }> = [];
  const fallbackIndices: number[] = [];
  const fallbackItems: Array<{ articleId: string; type: InteractionType }> = [];
  let restoredExplicitPreference = false;
  matchedRows.forEach((row, index) => {
    const metadata = parsedMetadataByIndex[index] || {};
    const isNonEvidenceMarker =
      Boolean(metadata.auto) || Boolean(metadata.training_reset_at);
    if (
      !isNonEvidenceMarker &&
      reversibleTypes.has(row.interaction_type as InteractionType)
    ) {
      if (EXPLICIT_PREFERENCE_INTERACTION_TYPES.has(row.interaction_type)) {
        restoredExplicitPreference = true;
      }
      if (Array.isArray(metadata.preference_deltas)) {
        learnableIndices.push(index);
        restorableEvents.push({
          deltas: metadata.preference_deltas,
          timestamp: Number(row.timestamp),
        });
      } else {
        fallbackIndices.push(index);
        fallbackItems.push({
          articleId: row.article_id,
          type: row.interaction_type as InteractionType,
        });
      }
    }
  });

  const changedFeatureKeySet = new Set<string>();
  const { changedFeatureKeys, restoredDeltasByEvent } =
    restorePreferenceMemoryDeltasBatch(restorableEvents);
  for (const key of changedFeatureKeys) {
    changedFeatureKeySet.add(key);
  }
  const deltasByRowIndex = new Map<number, unknown>();
  learnableIndices.forEach((rowIndex, itemIdx) => {
    const restored = restoredDeltasByEvent[itemIdx];
    if (restored !== null) {
      deltasByRowIndex.set(rowIndex, restored);
    }
  });

  if (fallbackItems.length > 0) {
    const fallbackResult =
      updatePreferenceMemoryFromInteractions(fallbackItems);
    for (const key of fallbackResult.changedFeatureKeys) {
      changedFeatureKeySet.add(key);
    }
    fallbackIndices.forEach((rowIndex, itemIdx) => {
      const deltas = fallbackResult.deltasByItem[itemIdx];
      if (deltas && deltas.length > 0) {
        deltasByRowIndex.set(rowIndex, deltas);
      }
    });
  }

  const metadataUpdates = matchedRows.map((row, index) => {
    const metadata = parsedMetadataByIndex[index] || {};
    delete metadata.undone_at;
    delete metadata.undo_operation_id;
    const isNonEvidenceMarker =
      Boolean(metadata.auto) || Boolean(metadata.training_reset_at);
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

  for (let offset = 0; offset < metadataUpdates.length; offset += 300) {
    const chunk = metadataUpdates.slice(offset, offset + 300);
    const valuesSql = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap((item) => [item.id, item.metadata]);
    db.prepare(
      `WITH restored(id, metadata) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_interactions
       SET metadata = restored.metadata
       FROM restored
       WHERE user_interactions.id = restored.id`,
    ).run(...params);
  }

  return {
    changedFeatureKeys: [...changedFeatureKeySet],
    restoredExplicitPreference,
  };
}

export function undoArticleState(input: {
  operationId?: string;
  idempotencyKey?: string;
  visibleArticleIds?: unknown;
}): UndoResult;
export function undoArticleState(operationId: string): UndoResult;
export function undoArticleState(
  input:
    | {
        operationId?: string;
        idempotencyKey?: string;
        visibleArticleIds?: unknown;
      }
    | string,
): UndoResult {
  const operationId =
    typeof input === 'string' ? input.trim() : input.operationId?.trim();
  const idempotencyKey =
    typeof input === 'string' ? undefined : input.idempotencyKey?.trim();
  if (!operationId && !idempotencyKey) {
    throw new ArticleStateError('operationId or idempotencyKey is required');
  }

  const db = getDb();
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
      restoredArticleIds: [],
      conflicts: [],
    };
  }

  const undoOperationId = crypto.randomUUID();
  const now = Date.now();
  let shouldWakePoller = false;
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
      const reversedFeatures = new Set<string>();
      let canUnhideSiblings = false;
      let hasExplicitUndo = false;

      for (const row of activeRows) {
        const before = parseState(row.before_state);
        const after = parseState(row.after_state);
        const current = currentStates.get(row.article_id);
        if (!current) {
          throw new ArticleStateError('Article not found', 404);
        }
        if (
          current.stateVersion !== after.stateVersion ||
          !sameState(current, after)
        ) {
          continue;
        }
        if (sameState(before, after)) {
          historyIdsToMarkUndone.push(row.id);
          restored.push(row.article_id);
          continue;
        }

        pendingArticleRestores.push({
          id: row.article_id,
          state: before,
          clearClearedAt: before.hidden ? 0 : 1,
        });
        currentStates.set(row.article_id, {
          ...before,
          stateVersion: current.stateVersion + 1,
        });
        historyIdsToMarkUndone.push(row.id);
        if (before.hidden) {
          preserveHiddenArticleIds.push(row.article_id);
        }
        if (
          row.action === 'save' ||
          row.action === 'unsave' ||
          row.action === 'thumbs_up' ||
          row.action === 'unthumbs_up' ||
          row.action === 'boost' ||
          row.action === 'reject' ||
          row.action === 'unreject' ||
          before.saved !== after.saved ||
          before.rejected !== after.rejected ||
          before.thumbsDown !== after.thumbsDown ||
          before.thumbsUp !== after.thumbsUp ||
          before.boosted !== after.boosted
        ) {
          hasExplicitUndo = true;
        }
        if (
          row.action === 'reject' ||
          row.action === 'unsave' ||
          row.action === 'unthumbs_up'
        ) {
          canUnhideSiblings = true;
        } else if (row.action === 'state_change') {
          if (
            (after.rejected && !before.rejected) ||
            (!after.saved && before.saved) ||
            (!after.thumbsUp && before.thumbsUp)
          ) {
            canUnhideSiblings = true;
          }
        }
        operationsByArticle.set(row.article_id, row.operation_id);
        restored.push(row.article_id);
        changedRestored.push(row.article_id);
      }

      batchUpdateArticles(pendingArticleRestores, now);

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

      const undoneBatch = markOperationInteractionsUndoneBatch(
        operationsByArticle,
        undoOperationId,
        now,
      );
      for (const key of undoneBatch.reversedFeatureKeys) {
        reversedFeatures.add(key);
      }
      const restoredBatch =
        restoreInteractionsUndoneByBatch(operationsByArticle);
      for (const key of restoredBatch.changedFeatureKeys) {
        reversedFeatures.add(key);
      }
      if (
        undoneBatch.undoneExplicitPreference ||
        restoredBatch.restoredExplicitPreference
      ) {
        hasExplicitUndo = true;
      }
      if (undoneBatch.undoneExplicitNegative) {
        canUnhideSiblings = true;
      }

      if (changedRestored.length) {
        if (hasExplicitUndo) {
          const refresh = refreshRankingAfterReversal({
            articleIds: changedRestored,
            changedFeatureKeys: [...reversedFeatures],
            visibleArticleIds:
              typeof input === 'string' ? undefined : input.visibleArticleIds,
            includeFeedSiblings: true,
            preserveHiddenArticleIds,
            allowAutoHideReconcileUnhide: canUnhideSiblings,
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        } else {
          const refresh = refreshRankingAfterProfileMutations(changedRestored, {
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      }
      return restored;
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  const restoredSet = new Set(restoredArticleIds);
  const conflicts = rows
    .filter((row) => row.undone_at === null && !restoredSet.has(row.article_id))
    .map((row) => row.article_id);

  return {
    operationId: rows[0].operation_id,
    idempotencyKey: rows[0].idempotency_key,
    alreadyUndone: false,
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
    `,
    )
    .get() as Record<string, number>;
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

export type RecoveryArticle = ArticleState & {
  id: string;
  title: string;
  url: string;
  feedId: string;
  feedTitle: string;
  hideReason: HideReason;
  stateChangedAt: number | null;
};

export type RecoveryListResult = {
  articles: RecoveryArticle[];
  nextCursor: string | null;
  reasonCounts: RecoveryReasonCounts;
  feeds: RecoveryFeedOption[];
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

function buildRecoveryHideReasonExpression(alias: string): string {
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

export function listRecoveryArticles(
  options: {
    limit?: number;
    cursor?: string;
    feedId?: string;
    q?: string;
    reason?: RecoveryReasonFilter;
    kind?: RecoveryKind;
  } = {},
): RecoveryListResult {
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

  let normalizedSearch: ReturnType<typeof normalizeFtsSearchQuery> = null;
  if (options.q !== undefined) {
    try {
      normalizedSearch = normalizeFtsSearchQuery(options.q);
    } catch (error: unknown) {
      if (error instanceof SearchQueryError) {
        throw new ArticleStateError(error.message, 400);
      }
      throw error;
    }
  }

  const effectiveReason: RecoveryReasonFilter | null =
    options.reason ?? (options.kind ? null : 'actionable');

  const feedId = options.feedId?.trim() || undefined;
  const cursor = options.cursor
    ? decodeRecoveryCursor(options.cursor)
    : undefined;

  const db = getDb();
  const feedRows = (
    feedId
      ? db
          .prepare(
            `
            SELECT f.id, COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS title,
                   f.enabled, COUNT(a.id) AS item_count
            FROM feeds f
            LEFT JOIN articles a
              ON a.feed_id = f.id
              AND a.cleared_at IS NULL
              AND (a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)
            GROUP BY f.id, f.title, f.url, f.enabled
            HAVING COUNT(a.id) > 0 OR f.id = ?
            ORDER BY LOWER(COALESCE(NULLIF(TRIM(f.title), ''), f.url)) ASC, f.id ASC
          `,
          )
          .all(feedId)
      : db
          .prepare(
            `
            SELECT f.id, COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS title,
                   f.enabled, COUNT(a.id) AS item_count
            FROM feeds f
            JOIN articles a
              ON a.feed_id = f.id
              AND a.cleared_at IS NULL
              AND (a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)
            GROUP BY f.id, f.title, f.url, f.enabled
            ORDER BY LOWER(COALESCE(NULLIF(TRIM(f.title), ''), f.url)) ASC, f.id ASC
          `,
          )
          .all()
  ) as Array<{
    id: string;
    title: string;
    enabled: number;
    item_count: number;
  }>;

  const feeds: RecoveryFeedOption[] = feedRows.map((row) => ({
    id: row.id,
    title: row.title,
    enabled: Boolean(row.enabled),
    count: Number(row.item_count || 0),
  }));

  if (normalizedSearch?.emptyMatch) {
    return {
      articles: [],
      nextCursor: null,
      reasonCounts: {
        actionable: 0,
        all: 0,
        preference_model: 0,
        manual_hide: 0,
        rejected: 0,
        hide_on_open: 0,
      },
      feeds,
    };
  }

  const hasPositiveFts = Boolean(
    normalizedSearch &&
    normalizedSearch.ftsQuery &&
    !normalizedSearch.standaloneNegation,
  );
  const searchJoin = hasPositiveFts
    ? 'JOIN article_search ON article_search.rowid = a.rowid'
    : '';
  const baseWhereParts = [
    'a.cleared_at IS NULL',
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)',
  ];
  const baseParams: Array<string | number> = [];

  if (feedId) {
    baseWhereParts.push('a.feed_id = ?');
    baseParams.push(feedId);
  }
  if (hasPositiveFts && normalizedSearch) {
    baseWhereParts.push('article_search MATCH ?');
    baseParams.push(normalizedSearch.ftsQuery);
  } else if (normalizedSearch?.standaloneNegation) {
    baseWhereParts.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.rowid = a.rowid AND article_search MATCH ?)',
    );
    baseParams.push(normalizedSearch.standaloneNegation);
  }

  const classifiedCte = `
    WITH classified AS (
      SELECT a.id, a.title, a.url, a.feed_id, COALESCE(f.title, '') AS feed_title,
             a.read, a.read_at, a.saved, a.saved_at, a.hidden, a.hidden_at,
             a.thumbs_up, a.boosted, a.thumbs_down, a.rejected, a.rejected_at, a.state_version,
             COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) AS state_changed_at,
             ${buildRecoveryHideReasonExpression('a')} AS hide_reason
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      ${searchJoin}
      WHERE ${baseWhereParts.join(' AND ')}
    )
  `;

  const rawCounts = db
    .prepare(
      `
      ${classifiedCte}
      SELECT
        COALESCE(SUM(CASE WHEN hide_reason != 'hide_on_open' THEN 1 ELSE 0 END), 0) AS actionable,
        COUNT(*) AS total_all,
        COALESCE(SUM(CASE WHEN hide_reason = 'preference_model' THEN 1 ELSE 0 END), 0) AS preference_model,
        COALESCE(SUM(CASE WHEN hide_reason = 'manual_hide' THEN 1 ELSE 0 END), 0) AS manual_hide,
        COALESCE(SUM(CASE WHEN hide_reason = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
        COALESCE(SUM(CASE WHEN hide_reason = 'hide_on_open' THEN 1 ELSE 0 END), 0) AS hide_on_open
      FROM classified
    `,
    )
    .get(...baseParams) as {
    actionable: number;
    total_all: number;
    preference_model: number;
    manual_hide: number;
    rejected: number;
    hide_on_open: number;
  };

  const reasonCounts: RecoveryReasonCounts = {
    actionable: Number(rawCounts?.actionable || 0),
    all: Number(rawCounts?.total_all || 0),
    preference_model: Number(rawCounts?.preference_model || 0),
    manual_hide: Number(rawCounts?.manual_hide || 0),
    rejected: Number(rawCounts?.rejected || 0),
    hide_on_open: Number(rawCounts?.hide_on_open || 0),
  };

  const filterWhereParts: string[] = [];
  const filterParams: Array<string | number> = [];

  if (effectiveReason === 'actionable') {
    filterWhereParts.push("hide_reason != 'hide_on_open'");
  } else if (effectiveReason && effectiveReason !== 'all') {
    filterWhereParts.push('hide_reason = ?');
    filterParams.push(effectiveReason);
  } else if (!effectiveReason && options.kind === 'hidden') {
    filterWhereParts.push('hidden = 1');
  } else if (!effectiveReason && options.kind === 'rejected') {
    filterWhereParts.push('(rejected = 1 OR thumbs_down = 1)');
  }

  if (cursor) {
    filterWhereParts.push(
      '(state_changed_at < ? OR (state_changed_at = ? AND id < ?))',
    );
    filterParams.push(cursor.timestamp, cursor.timestamp, cursor.id);
  }

  const filterWhere = filterWhereParts.length
    ? `WHERE ${filterWhereParts.join(' AND ')}`
    : '';

  const rows = db
    .prepare(
      `
      ${classifiedCte}
      SELECT id, title, url, feed_id, feed_title,
             read, read_at, saved, saved_at, hidden, hidden_at,
             thumbs_up, boosted, thumbs_down, rejected, rejected_at, state_version,
             state_changed_at, hide_reason
      FROM classified
      ${filterWhere}
      ORDER BY state_changed_at DESC, id DESC
      LIMIT ?
    `,
    )
    .all(...baseParams, ...filterParams, limit + 1) as Array<
    RawArticleState & {
      title: string;
      url: string;
      feed_id: string;
      feed_title: string;
      state_changed_at: number | null;
      hide_reason: HideReason;
    }
  >;
  const hasMore = rows.length > limit;
  const resultRows = hasMore ? rows.slice(0, limit) : rows;
  const articles: RecoveryArticle[] = resultRows.map((row) => ({
    id: row.id,
    title: row.title,
    url: row.url,
    feedId: row.feed_id,
    feedTitle: row.feed_title,
    ...toState(row),
    hideReason: row.hide_reason,
    stateChangedAt: row.state_changed_at,
  }));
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
  return { articles, nextCursor, reasonCounts, feeds };
}
