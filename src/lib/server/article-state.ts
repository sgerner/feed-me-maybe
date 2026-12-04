import crypto from 'node:crypto';
import { settlePendingAiMetadataIfIneligibleForArticles } from '#lib/server/ai/eligibility.ts';
import { getDb } from '#lib/server/db/index.ts';
import { enqueueAiForEligibleArticles } from '#lib/server/feed/job-queue.ts';
import {
  articleWebhookEventForAction,
  buildLatestHideInteractionSubquery,
  dispatchArticleWebhooks,
  forEachChunk,
  insertInteractionsBatch,
  interactionActiveSql,
  interactionMetadataFieldSql,
  parseInteractionMetadata,
  RECOVERY_HIDE_DECISION_ACTIONS,
  selectByIdsInChunks,
} from '#lib/server/interaction-helpers.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  getPureHideOnOpenArticleIds,
  markHideOnOpenInteractionsUndoneBatch,
} from '#lib/server/history.ts';
import {
  refreshRankingAfterFeedback,
  refreshRankingAfterProfileMutations,
  refreshRankingAfterReversal,
} from '#lib/server/ranking-freshness.ts';
import {
  getExplicitlyHiddenArticleIds,
  retractInteractionEvents,
  updateHeuristicScores,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import {
  appendSearchFilterClauses,
  EMPTY_SEARCH_QUERY_MESSAGE,
  parseSearchQuery,
  SearchQueryError,
  type ParsedSearchQuery,
} from '#lib/server/search.ts';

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
};

const SELECT_IN_CHUNK_SIZE = 500;
const UPDATE_IN_CHUNK_SIZE = 400;
const HISTORY_INSERT_CHUNK_SIZE = 100;
const ARTICLE_UPDATE_CHUNK_SIZE = 60;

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

type ReversibleAction =
  'hide' | 'reject' | 'save' | 'read' | 'thumbs_up' | 'boost';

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
      return !before.read && after.read;
    case 'thumbs_up':
      return !before.thumbsUp && after.thumbsUp;
    case 'boost':
      return (
        (!before.thumbsUp && after.thumbsUp) ||
        (before.hidden && !after.hidden) ||
        (before.rejected && !after.rejected)
      );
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
  } else if (action === 'unread' && before.read) {
    actions.push('read');
  } else if (action === 'unthumbs_up' && before.thumbsUp) {
    actions.push('thumbs_up', 'boost');
  } else if (action === 'thumbs_up' && (before.rejected || before.thumbsDown)) {
    actions.push('reject');
  } else if (action === 'boost') {
    if (before.rejected || before.thumbsDown) actions.push('reject');
    if (before.hidden) actions.push('hide');
    if (before.thumbsUp) actions.push('thumbs_up');
  } else if (action === 'reject' && before.thumbsUp) {
    actions.push('thumbs_up', 'boost');
  }
  return [...new Set(actions)];
}

function fetchActiveInteractionsForArticles(
  articleIds: readonly string[],
  includeAutoFlag: boolean,
): InteractionFeedbackRow[] {
  const autoExpr = includeAutoFlag
    ? `COALESCE(${interactionMetadataFieldSql('auto')}, 0)`
    : '0';
  return selectByIdsInChunks<InteractionFeedbackRow>(
    articleIds,
    (placeholders) =>
      `SELECT id, article_id, interaction_type, timestamp, metadata,
              COALESCE(${interactionMetadataFieldSql('operation_id')}, '') AS op_id,
              ${autoExpr} AS is_auto
       FROM user_interactions
       WHERE article_id IN (${placeholders})
         AND ${interactionActiveSql('metadata', 'is_null')}
       ORDER BY rowid ASC`,
  );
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

  const historyRowsByKey = new Map<
    string,
    Array<{
      operation_id: string;
      before_state: string;
      after_state: string;
    }>
  >();
  const actionPlaceholders = allActions.map(() => '?').join(', ');
  const historyRows = selectByIdsInChunks<{
    article_id: string;
    action: ReversibleAction;
    operation_id: string;
    before_state: string;
    after_state: string;
  }>(
    targetArticleIds,
    (placeholders) =>
      `SELECT article_id, action, operation_id, before_state, after_state
       FROM article_state_history
       WHERE article_id IN (${placeholders})
         AND action IN (${actionPlaceholders})
         AND undone_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    allActions,
  );
  for (const row of historyRows) {
    const key = `${row.article_id}\0${row.action}`;
    const list = historyRowsByKey.get(key);
    if (list) list.push(row);
    else historyRowsByKey.set(key, [row]);
  }

  const interactionsByArticle = new Map<string, InteractionFeedbackRow[]>();
  const activeScopedTypes = new Set<string>();
  for (const row of fetchActiveInteractionsForArticles(
    targetArticleIds,
    true,
  )) {
    const list = interactionsByArticle.get(row.article_id);
    if (list) list.push(row);
    else interactionsByArticle.set(row.article_id, [row]);
    if (row.op_id) {
      activeScopedTypes.add(
        `${row.article_id}\0${row.op_id}\0${row.interaction_type}`,
      );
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
      if (
        !markedInteractionIds.has(event.id) &&
        event.op_id === '' &&
        Number(event.is_auto) === 0 &&
        unscopedTypes.has(event.interaction_type)
      ) {
        markedInteractionIds.add(event.id);
        eventsToReverse.push(event);
      }
    }
  }

  for (const key of retractInteractionEvents(
    eventsToReverse,
    now,
    undoOperationId,
  )) {
    reversedFeatures.add(key);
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
    thumbsDown: Boolean(row.thumbs_down),
    rejected: Boolean(row.rejected) || Boolean(row.thumbs_down),
    rejectedAt: row.rejected_at === null ? null : Number(row.rejected_at),
    stateVersion: Number(row.state_version || 0),
  };
}

function getStatesMap(articleIds: string[]): Map<string, ArticleState> {
  const result = new Map<string, ArticleState>();
  const rows = selectByIdsInChunks<RawArticleState>(
    articleIds,
    (placeholders) => `
      SELECT id, read, read_at, saved, saved_at, hidden, hidden_at,
             thumbs_up, thumbs_down, rejected, rejected_at, state_version
      FROM articles WHERE id IN (${placeholders})
    `,
  );
  for (const row of rows) {
    result.set(row.id, toState(row));
  }
  return result;
}

function getState(articleId: string): ArticleState {
  const db = getDb();
  const row = db
    .prepare(
      `
      SELECT id, read, read_at, saved, saved_at, hidden, hidden_at,
             thumbs_up, thumbs_down, rejected, rejected_at, state_version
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
    a.thumbsDown === b.thumbsDown &&
    a.rejected === b.rejected &&
    a.rejectedAt === b.rejectedAt
  );
}

function clearNegativeState(state: ArticleState): void {
  state.hidden = false;
  state.hiddenAt = null;
  state.thumbsDown = false;
  state.rejected = false;
  state.rejectedAt = null;
}

function stateAfterAction(
  before: ArticleState,
  action: HistoryAction,
  now: number,
  patch: ArticleStatePatch = {},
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
    case 'unreject':
    case 'restore':
      clearNegativeState(after);
      break;
    case 'reject':
      after.thumbsUp = false;
      after.thumbsDown = true;
      after.rejected = true;
      after.rejectedAt ??= now;
      after.hidden = true;
      after.hiddenAt ??= now;
      break;
    case 'thumbs_up':
      after.thumbsUp = true;
      after.thumbsDown = false;
      after.rejected = false;
      after.rejectedAt = null;
      break;
    case 'unthumbs_up':
      after.thumbsUp = false;
      break;
    case 'boost':
      after.thumbsUp = true;
      clearNegativeState(after);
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
  now?: number;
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
    if (before.thumbsUp !== after.thumbsUp) domains.add('thumbs_up');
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

function mergeLatestRows(
  target: Map<string, number>,
  rows: ReadonlyArray<{ article_id: string; latest: number | null }>,
): void {
  for (const row of rows) {
    target.set(
      row.article_id,
      Math.max(target.get(row.article_id) || 0, Number(row.latest || 0)),
    );
  }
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
  forEachChunk(uniqueIds, SELECT_IN_CHUNK_SIZE, (chunk) => {
    const placeholders = chunk.map(() => '?').join(', ');

    if (matchingHistoryActions.length > 0) {
      mergeLatestRows(
        latestById,
        db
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
        }>,
      );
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
      mergeLatestRows(
        latestById,
        db
          .prepare(
            `SELECT article_id,
                    MAX(
                      COALESCE(${interactionMetadataFieldSql('queued_at')}, timestamp)
                    ) AS latest
             FROM user_interactions
             WHERE article_id IN (${placeholders})
               AND interaction_type IN (${interactionPlaceholders})
               AND COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0
             GROUP BY article_id`,
          )
          .all(...chunk, ...interactionTypes) as Array<{
          article_id: string;
          latest: number | null;
        }>,
      );
    }

    if (
      targetDomains.has('read') ||
      targetDomains.has('hide') ||
      targetDomains.has('save')
    ) {
      mergeLatestRows(
        latestById,
        db
          .prepare(
            `SELECT id AS article_id, COALESCE(cleared_at, 0) AS latest
             FROM articles
             WHERE id IN (${placeholders})
               AND cleared_at IS NOT NULL`,
          )
          .all(...chunk) as Array<{
          article_id: string;
          latest: number | null;
        }>,
      );
    }
  });
  return latestById;
}

export function getServerStateWatermark(): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT MAX(
        COALESCE((
          SELECT MAX(MAX(COALESCE(created_at, 0), COALESCE(undone_at, 0)))
          FROM article_state_history
        ), 0),
        COALESCE((
          SELECT MAX(COALESCE(timestamp, 0))
          FROM user_interactions
          WHERE COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0
        ), 0),
        COALESCE((
          SELECT MAX(
            MAX(
              COALESCE(saved_at, 0),
              CASE WHEN saved = 1 THEN COALESCE(updated_at, created_at, fetched_at, 0) ELSE 0 END,
              COALESCE(rejected_at, 0),
              CASE WHEN cleared_at IS NULL THEN COALESCE(read_at, 0) ELSE 0 END
            )
          )
          FROM articles
        ), 0)
      ) AS watermark`,
    )
    .get() as { watermark: number | null } | undefined;
  return Math.max(0, Math.floor(Number(row?.watermark || 0)));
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
  forEachChunk(updates, ARTICLE_UPDATE_CHUNK_SIZE, (chunk) => {
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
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
         thumbs_up, thumbs_down, rejected, rejected_at, clear_cleared_at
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
         thumbs_down = state_updates.thumbs_down,
         rejected = state_updates.rejected,
         rejected_at = state_updates.rejected_at,
         cleared_at = CASE WHEN state_updates.clear_cleared_at = 1 THEN NULL ELSE articles.cleared_at END,
         state_version = articles.state_version + 1,
         updated_at = ?
       FROM state_updates
       WHERE articles.id = state_updates.id`,
    ).run(...params);
  });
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
  forEachChunk(rows, HISTORY_INSERT_CHUNK_SIZE, (chunk) => {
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
  });
}

function insertOperationInteractions(
  items: StateChange[],
  interactionType: string,
  operationId: string,
  idempotencyKey: string,
  now: number,
  queuedAt: number | undefined,
  extraForItem: (change: StateChange, index: number) => Record<string, unknown>,
): void {
  insertInteractionsBatch(
    items.map((change, index) => ({
      articleId: change.articleId,
      interactionType,
      timestamp: now,
      metadata: interactionMetadata(operationId, idempotencyKey, {
        ...(queuedAt !== undefined ? { queued_at: queuedAt } : {}),
        ...extraForItem(change, index),
      }),
    })),
  );
}

function refreshAfterStateReversal(input: {
  articleIds: string[];
  reversedFeatures: Set<string>;
  includeFeedSiblings: boolean;
  visibleArticleIds?: unknown;
  fallback: 'profile_mutations' | 'heuristic_only';
  now: number;
}): boolean {
  if (input.reversedFeatures.size > 0) {
    const refresh = refreshRankingAfterReversal({
      articleIds: input.articleIds,
      changedFeatureKeys: [...input.reversedFeatures],
      visibleArticleIds: input.visibleArticleIds,
      includeFeedSiblings: input.includeFeedSiblings,
      wakePoller: false,
      now: input.now,
    });
    return refresh.enabledArticleIds.length > 0;
  }
  if (input.fallback === 'profile_mutations') {
    const refresh = refreshRankingAfterProfileMutations(input.articleIds, {
      wakePoller: false,
      now: input.now,
    });
    return refresh.enabledArticleIds.length > 0;
  }
  updateHeuristicScores(input.articleIds, { now: input.now });
  return false;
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
    now?: number;
  },
): StateMutationResult;
export function applyArticleState(
  inputOrArticleIds: ArticleStateMutationInput | string[],
  patch: ArticleStatePatch = {},
  options: {
    action?: string;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
    now?: number;
  } = {},
): StateMutationResult {
  const input: {
    articleIds: string[];
    action: HistoryAction;
    idempotencyKey?: string;
    visibleArticleIds?: unknown;
    queuedAt?: number;
    expectedStateVersion?: number;
    now?: number;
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
        now: options.now,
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
  const now = input.now ?? Date.now();
  const stateTimestamp =
    input.queuedAt !== undefined && Number.isFinite(input.queuedAt)
      ? Math.min(now, input.queuedAt)
      : now;
  let shouldWakePoller = false;
  const changes = db.transaction(() => {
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
    const checkAutoHideOnUnread =
      input.action === 'unread' ||
      (input.action === 'state_change' &&
        input.patch?.read === false &&
        input.patch?.hidden === undefined);
    const pureHideOnOpenIds = checkAutoHideOnUnread
      ? getPureHideOnOpenArticleIds(
          articleIds.filter((id) => beforeStates.get(id)?.hidden),
        )
      : new Set<string>();

    const planned = articleIds.map((articleId) => {
      const before = beforeStates.get(articleId)!;
      const next = stateAfterAction(
        before,
        input.action,
        stateTimestamp,
        input.patch,
      );
      const clearAutoHideOnUnread =
        checkAutoHideOnUnread &&
        before.hidden &&
        pureHideOnOpenIds.has(articleId);
      if (clearAutoHideOnUnread) {
        next.hidden = false;
        next.hiddenAt = null;
      }
      // A model or hide-on-open may already have set hidden=1. A user's
      // explicit Hide still needs a reversible state change so its preference
      // delta and heuristic penalty are recorded independently.
      if (
        input.action === 'hide' &&
        before.hidden &&
        !explicitlyHiddenIds.has(articleId)
      ) {
        next.hiddenAt = Math.max(stateTimestamp, (before.hiddenAt ?? 0) + 1);
      }
      const changed = !sameState(before, next);
      return { articleId, before, next, changed, clearAutoHideOnUnread };
    });

    const pendingUpdates: ArticleStateUpdateRow[] = [];
    const changedLookupIds: string[] = [];
    const clearAutoHideIds: string[] = [];
    for (const item of planned) {
      if (!item.changed) continue;
      changedLookupIds.push(item.articleId);
      if (item.clearAutoHideOnUnread) {
        clearAutoHideIds.push(item.articleId);
      }
      pendingUpdates.push({
        id: item.articleId,
        state: item.next,
        clearClearedAt: !item.next.hidden || input.action === 'reject' ? 1 : 0,
      });
    }

    batchUpdateArticles(pendingUpdates, now);
    if (clearAutoHideIds.length > 0) {
      markHideOnOpenInteractionsUndoneBatch(clearAutoHideIds, now, operationId);
    }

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
    let reversedNegativeFeedback = false;
    if (ARTICLE_STATE_ACTIONS.includes(input.action as ArticleStateAction)) {
      const actionName = input.action as ArticleStateAction;
      for (const change of output) {
        if (!change.changed) continue;
        const superseded = actionsSupersededByAction(actionName, change.before);
        if (!superseded.length) continue;
        if (superseded.includes('reject') || superseded.includes('hide')) {
          reversedNegativeFeedback = true;
        }
        supersededByArticle.set(change.articleId, superseded);
      }
    }
    const { undoneOperations, reversedFeatures } =
      reverseSupersededInteractionsBatch(supersededByArticle, operationId, now);

    const changedItems = output.filter((change) => change.changed);
    const changedArticleIds = changedItems.map((change) => change.articleId);
    if (changedItems.length > 0) {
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
          includeFeedSiblings: reversedNegativeFeedback,
          wakePoller: false,
          now,
        });
        shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
      }
      if (input.action === 'read') {
        const { deltasByItem } = updatePreferenceMemoryFromInteractions(
          changedArticleIds.map((articleId) => ({
            articleId,
            type: 'read',
          })),
          { now },
        );
        insertOperationInteractions(
          changedItems,
          input.action,
          operationId,
          idempotencyKey,
          now,
          input.queuedAt,
          (_change, index) => ({
            preference_deltas: deltasByItem[index] || [],
          }),
        );
        const refresh = refreshRankingAfterProfileMutations(changedArticleIds, {
          wakePoller: false,
          now,
        });
        shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
      } else if (
        input.action === 'unread' ||
        input.action === 'unsave' ||
        input.action === 'unhide' ||
        input.action === 'unreject' ||
        input.action === 'restore' ||
        input.action === 'unthumbs_up'
      ) {
        insertOperationInteractions(
          changedItems,
          input.action,
          operationId,
          idempotencyKey,
          now,
          input.queuedAt,
          (change) => ({
            undo_of_operation_ids: undoneOperations.get(change.articleId) || [],
          }),
        );
        const fallback =
          input.action === 'unhide' ||
          input.action === 'unreject' ||
          input.action === 'restore'
            ? 'profile_mutations'
            : 'heuristic_only';
        shouldWakePoller ||= refreshAfterStateReversal({
          articleIds: changedArticleIds,
          reversedFeatures,
          includeFeedSiblings: reversedNegativeFeedback,
          visibleArticleIds: input.visibleArticleIds,
          fallback,
          now,
        });
      } else if (input.action === 'state_change') {
        const patchSuperseded = new Map<string, ReversibleAction[]>();
        for (const change of changedItems) {
          const patchActions: ReversibleAction[] = [];
          if (change.before.hidden && !change.after.hidden)
            patchActions.push('hide');
          if (change.before.rejected && !change.after.rejected)
            patchActions.push('reject');
          if (change.before.saved && !change.after.saved)
            patchActions.push('save');
          if (change.before.read && !change.after.read)
            patchActions.push('read');
          if (change.before.thumbsUp && !change.after.thumbsUp) {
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
        if (reversedFeatures.size > 0) {
          shouldWakePoller ||= refreshAfterStateReversal({
            articleIds: changedArticleIds,
            reversedFeatures,
            includeFeedSiblings: reversedNegativeFeedback,
            visibleArticleIds: input.visibleArticleIds,
            fallback: 'heuristic_only',
            now,
          });
        } else {
          const profileMutatedIds: string[] = [];
          const heuristicOnlyIds: string[] = [];
          for (const change of changedItems) {
            if (
              (change.before.hidden && !change.after.hidden) ||
              (change.before.rejected && !change.after.rejected)
            ) {
              profileMutatedIds.push(change.articleId);
            } else {
              heuristicOnlyIds.push(change.articleId);
            }
          }
          if (profileMutatedIds.length > 0) {
            const refresh = refreshRankingAfterProfileMutations(
              profileMutatedIds,
              { wakePoller: false, now },
            );
            shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
          }
          if (heuristicOnlyIds.length > 0) {
            updateHeuristicScores(heuristicOnlyIds, { now });
          }
        }
      }
      settlePendingAiMetadataIfIneligibleForArticles(
        changedArticleIds,
        now,
        db,
      );
      if (
        input.action === 'save' ||
        input.action === 'unhide' ||
        input.action === 'unreject' ||
        input.action === 'restore' ||
        input.action === 'boost' ||
        input.action === 'thumbs_up' ||
        input.action === 'state_change'
      ) {
        if (enqueueAiForEligibleArticles(changedArticleIds, { now }) > 0) {
          shouldWakePoller = true;
        }
      }
    }
    return output;
  })();

  if (shouldWakePoller) {
    wakePoller();
  }

  const webhookEventType = articleWebhookEventForAction(input.action);
  if (webhookEventType) {
    const webhookArticleIds = changes
      .filter(
        (change) =>
          change.changed &&
          ((input.action !== 'thumbs_up' && input.action !== 'boost') ||
            change.after.thumbsUp),
      )
      .map((change) => change.articleId);
    dispatchArticleWebhooks(webhookArticleIds, webhookEventType, now, db);
  }
  return { operationId, idempotencyKey, idempotent: false, changes };
}

function markOperationInteractionsUndoneBatch(
  operationsByArticle: Map<string, string>,
  undoOperationId: string,
  now: number,
): string[] {
  if (operationsByArticle.size === 0) return [];
  const matchedEvents = fetchActiveInteractionsForArticles(
    [...operationsByArticle.keys()],
    false,
  ).filter(
    (row) => row.op_id && operationsByArticle.get(row.article_id) === row.op_id,
  );
  return retractInteractionEvents(matchedEvents, now, undoOperationId);
}

function restoreInteractionsUndoneByBatch(
  operationsByArticle: Map<string, string>,
  now: number,
): string[] {
  if (operationsByArticle.size === 0) return [];
  const db = getDb();
  const matchedRows = selectByIdsInChunks<{
    id: string;
    article_id: string;
    interaction_type: string;
    metadata: string | null;
    undo_op_id: string;
  }>(
    [...operationsByArticle.keys()],
    (placeholders) =>
      `SELECT id, article_id, interaction_type, metadata,
              COALESCE(${interactionMetadataFieldSql('undo_operation_id')}, '') AS undo_op_id
       FROM user_interactions
       WHERE article_id IN (${placeholders})
         AND ${interactionMetadataFieldSql('undo_operation_id')} IS NOT NULL
       ORDER BY rowid ASC`,
  ).filter(
    (row) =>
      row.undo_op_id &&
      operationsByArticle.get(row.article_id) === row.undo_op_id,
  );

  if (!matchedRows.length) return [];

  const reversibleTypes = new Set<InteractionType>([
    'hide',
    'thumbs_down',
    'save',
    'read',
    'thumbs_up',
    'boost',
  ]);
  const parsedMetadataByRow = matchedRows.map((row) =>
    parseInteractionMetadata(row.metadata),
  );
  const learnableIndices: number[] = [];
  const learnableItems: Array<{ articleId: string; type: InteractionType }> =
    [];
  matchedRows.forEach((row, index) => {
    if (
      !parsedMetadataByRow[index].auto &&
      reversibleTypes.has(row.interaction_type as InteractionType)
    ) {
      learnableIndices.push(index);
      learnableItems.push({
        articleId: row.article_id,
        type: row.interaction_type as InteractionType,
      });
    }
  });

  const { changedFeatureKeys, deltasByItem } =
    updatePreferenceMemoryFromInteractions(learnableItems, { now });
  const deltasByRowIndex = new Map<number, unknown>();
  learnableIndices.forEach((rowIndex, itemIdx) => {
    deltasByRowIndex.set(rowIndex, deltasByItem[itemIdx] || []);
  });

  const metadataUpdates = matchedRows.map((row, index) => {
    const metadata = parsedMetadataByRow[index];
    delete metadata.undone_at;
    delete metadata.undo_operation_id;
    if (deltasByRowIndex.has(index)) {
      metadata.preference_deltas = deltasByRowIndex.get(index);
    }
    return {
      id: row.id,
      metadata: JSON.stringify(metadata),
    };
  });

  forEachChunk(metadataUpdates, 300, (chunk) => {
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
  });

  return changedFeatureKeys;
}

export function undoArticleState(input: {
  operationId?: string;
  idempotencyKey?: string;
  now?: number;
}): UndoResult;
export function undoArticleState(operationId: string): UndoResult;
export function undoArticleState(
  input:
    { operationId?: string; idempotencyKey?: string; now?: number } | string,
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
  const now = (typeof input === 'string' ? undefined : input.now) ?? Date.now();
  let shouldWakePoller = false;
  const restoredArticleIds = db.transaction(() => {
    const activeRows = rows.filter((row) => row.undone_at === null);
    const currentStates = getStatesMap(activeRows.map((row) => row.article_id));

    const restored: string[] = [];
    const changedRestored: string[] = [];
    const historyIdsToMarkUndone: string[] = [];
    const pendingArticleRestores: ArticleStateUpdateRow[] = [];
    const operationsByArticle = new Map<string, string>();
    const reversedFeatures = new Set<string>();
    let includeFeedSiblings = false;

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
      if (row.action === 'reject' || row.action === 'hide') {
        includeFeedSiblings = true;
      }
      operationsByArticle.set(row.article_id, row.operation_id);
      restored.push(row.article_id);
      changedRestored.push(row.article_id);
    }

    batchUpdateArticles(pendingArticleRestores, now);

    forEachChunk(historyIdsToMarkUndone, UPDATE_IN_CHUNK_SIZE, (chunk) => {
      db.prepare(
        `UPDATE article_state_history
         SET undone_at = ?
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      ).run(now, ...chunk);
    });

    for (const key of markOperationInteractionsUndoneBatch(
      operationsByArticle,
      undoOperationId,
      now,
    )) {
      reversedFeatures.add(key);
    }
    for (const key of restoreInteractionsUndoneByBatch(
      operationsByArticle,
      now,
    )) {
      reversedFeatures.add(key);
    }

    if (changedRestored.length) {
      settlePendingAiMetadataIfIneligibleForArticles(changedRestored, now, db);
      if (enqueueAiForEligibleArticles(changedRestored, { now }) > 0) {
        shouldWakePoller = true;
      }
      if (reversedFeatures.size > 0 || includeFeedSiblings) {
        const refresh = refreshRankingAfterReversal({
          articleIds: changedRestored,
          changedFeatureKeys: [...reversedFeatures],
          includeFeedSiblings,
          wakePoller: false,
          now,
        });
        shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
      } else {
        const refresh = refreshRankingAfterProfileMutations(changedRestored, {
          wakePoller: false,
          now,
        });
        shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
      }
    }
    return restored;
  })();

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
  const manualSubquery = buildLatestHideInteractionSubquery({
    articleIdExpr: `${alias}.id`,
    actions: RECOVERY_HIDE_DECISION_ACTIONS,
    manualHideFilter: 'non_auto',
  });
  const activeReasonSelect = `CASE
          WHEN ui.interaction_type != 'hide' THEN 'manual_hide'
          WHEN ${interactionMetadataFieldSql('reason', 'ui.metadata')} = 'preference_model' THEN 'preference_model'
          ELSE 'hide_on_open'
        END`;
  const activeSubquery = buildLatestHideInteractionSubquery({
    articleIdExpr: `${alias}.id`,
    actions: RECOVERY_HIDE_DECISION_ACTIONS,
    manualHideFilter: 'any',
    selectExpr: activeReasonSelect,
  });
  return `
    CASE
      WHEN ${alias}.rejected = 1 OR ${alias}.thumbs_down = 1 THEN 'rejected'
      WHEN COALESCE((${manualSubquery}), '') = 'hide' THEN 'manual_hide'
      ELSE COALESCE((${activeSubquery}), 'manual_hide')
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

    const classifiedOrderClause = searchClauses.hasPositiveFts
      ? ''
      : 'ORDER BY COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) DESC, a.id DESC';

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
        ${classifiedOrderClause}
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
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 0,
    };
    for (const row of relevantRows) {
      reasonCounts.actionable += Number(row.actionable || 0);
      reasonCounts.all += Number(row.total_all || 0);
      reasonCounts.preference_model += Number(row.preference_model || 0);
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
      SELECT id, title, url, feed_id, feed_title,
             read, read_at, saved, saved_at, hidden, hidden_at,
             thumbs_up, thumbs_down, rejected, rejected_at, state_version,
             state_changed_at, hide_reason
      FROM (
        SELECT a.id, a.title, a.url, a.feed_id,
               COALESCE(f.title, '') AS feed_title,
               a.read, a.read_at, a.saved, a.saved_at, a.hidden, a.hidden_at,
               a.thumbs_up, a.thumbs_down, a.rejected, a.rejected_at, a.state_version,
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
    `,
    )
    .all(...rowParams, ...outerReasonPredicate.params, limit + 1) as Array<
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
