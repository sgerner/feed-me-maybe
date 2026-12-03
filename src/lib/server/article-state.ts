import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import {
  articleWebhookEventForAction,
  buildArticleHideReasonSql,
  dispatchArticleWebhooks,
  forEachChunk,
  insertInteractionsBatch,
  interactionActiveSql,
  interactionMetadataFieldSql,
  markInteractionsUndone,
  parseInteractionMetadata,
  selectByIdsInChunks,
} from '#lib/server/interaction-helpers.ts';
import {
  refreshRankingAfterFeedback,
  refreshRankingAfterReversal,
} from '#lib/server/ranking-freshness.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  getActivelyHiddenArticleIds,
  getArticleHideReasonsMap,
  getExplicitlyHiddenArticleIds,
  restorePreferenceMemoryDeltasBatch,
  retractInteractionEvents,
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
  reason: string;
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
      return !before.thumbsUp && after.thumbsUp;
    case 'boost':
      return (
        (!before.boosted && after.boosted) ||
        (!before.thumbsUp && after.thumbsUp) ||
        (before.hidden && !after.hidden) ||
        (before.rejected && !after.rejected)
      );
  }
}

function actionsSupersededByAction(
  action: ArticleStateAction,
  before: ArticleState,
  after: ArticleState,
): ReversibleAction[] {
  const actions: ReversibleAction[] = [];
  if (action === 'unhide' || action === 'unreject' || action === 'restore') {
    if (before.hidden) actions.push('hide');
    if (before.rejected || before.thumbsDown) actions.push('reject');
  } else if (action === 'unsave' && before.saved) {
    actions.push('save');
  } else if (action === 'unread') {
    if (before.read) actions.push('read', 'open');
  } else if (action === 'unthumbs_up' && (before.thumbsUp || before.boosted)) {
    actions.push('thumbs_up', 'boost');
  } else if (action === 'thumbs_up') {
    if (before.rejected || before.thumbsDown) actions.push('reject');
    if (before.hidden && !after.hidden) actions.push('hide');
  } else if (action === 'boost') {
    if (before.rejected || before.thumbsDown) actions.push('reject');
    if (before.hidden) actions.push('hide');
    if (before.thumbsUp && !before.boosted) actions.push('thumbs_up');
  } else if (action === 'reject' && (before.thumbsUp || before.boosted)) {
    actions.push('thumbs_up', 'boost');
  }
  return [...new Set(actions)];
}

function fetchActiveInteractionsForArticles(
  articleIds: string[],
): InteractionFeedbackRow[] {
  return selectByIdsInChunks<InteractionFeedbackRow>(
    articleIds,
    (placeholders) => `
      SELECT id, article_id, interaction_type, timestamp, metadata,
             COALESCE(${interactionMetadataFieldSql('operation_id')}, '') AS op_id,
             COALESCE(${interactionMetadataFieldSql('auto')}, 0) AS is_auto,
             COALESCE(${interactionMetadataFieldSql('reason')}, '') AS reason
      FROM user_interactions
      WHERE article_id IN (${placeholders})
        AND ${interactionActiveSql('metadata', 'is_null')}
      ORDER BY rowid ASC`,
    [],
    SELECT_IN_CHUNK_SIZE,
  );
}

function batchMarkOpenAutoHideUndone(
  articleIds: string[],
  undoOperationId: string,
  now: number,
): void {
  if (!articleIds.length) return;
  const rows = selectByIdsInChunks<{ id: string }>(
    articleIds,
    (placeholders) => `
      SELECT id FROM user_interactions
      WHERE article_id IN (${placeholders})
        AND interaction_type = 'hide'
        AND COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 1
        AND COALESCE(${interactionMetadataFieldSql('reason')}, '') != 'preference_model'
        AND ${interactionActiveSql()}
    `,
    [],
    SELECT_IN_CHUNK_SIZE,
  );
  if (rows.length > 0) {
    markInteractionsUndone(
      rows.map((row) => row.id),
      now,
      undoOperationId,
    );
  }
}

function reverseSupersededInteractionsBatch(
  supersededByArticle: Map<string, ReversibleAction[]>,
  undoOperationId: string,
  now: number,
): {
  undoneOperations: Map<string, string[]>;
  reversedFeatures: Set<string>;
  reversedNegativeFeedback: boolean;
} {
  const undoneOperations = new Map<string, string[]>();
  const reversedFeatures = new Set<string>();
  if (supersededByArticle.size === 0) {
    return {
      undoneOperations,
      reversedFeatures,
      reversedNegativeFeedback: false,
    };
  }

  const targetArticleIds = [...supersededByArticle.keys()];
  const historyActions = [
    ...new Set(
      [...supersededByArticle.values()]
        .flat()
        .filter((action) => action !== 'open'),
    ),
  ] as ReversibleAction[];

  const historyRows = historyActions.length
    ? selectByIdsInChunks<{
        article_id: string;
        action: ReversibleAction;
        operation_id: string;
        before_state: string;
        after_state: string;
      }>(
        targetArticleIds,
        (placeholders) => `
          SELECT article_id, action, operation_id, before_state, after_state
          FROM article_state_history
          WHERE article_id IN (${placeholders})
            AND action IN (${historyActions.map(() => '?').join(', ')})
            AND undone_at IS NULL
          ORDER BY created_at DESC, id DESC`,
        historyActions,
        SELECT_IN_CHUNK_SIZE,
      )
    : [];
  const historyRowsByKey = new Map<string, typeof historyRows>();
  for (const row of historyRows) {
    const key = `${row.article_id}\0${row.action}`;
    const list = historyRowsByKey.get(key);
    if (list) list.push(row);
    else historyRowsByKey.set(key, [row]);
  }

  const interactionsByArticle = new Map<string, InteractionFeedbackRow[]>();
  const activeScopedTypes = new Set<string>();
  for (const row of fetchActiveInteractionsForArticles(targetArticleIds)) {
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
      if (priorAction === 'open') continue;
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
      const isMatchingManualUnscoped =
        event.op_id === '' &&
        Number(event.is_auto) === 0 &&
        unscopedTypes.has(event.interaction_type);
      const isMatchingModelAutoHide =
        event.op_id === '' &&
        Number(event.is_auto) !== 0 &&
        event.interaction_type === 'hide' &&
        event.reason === 'preference_model' &&
        unscopedTypes.has('hide');
      if (
        !markedInteractionIds.has(event.id) &&
        (isMatchingManualUnscoped || isMatchingModelAutoHide)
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

  const reversedNegativeFeedback = eventsToReverse.some(
    (event) =>
      Number(event.is_auto) === 0 &&
      (event.interaction_type === 'hide' ||
        event.interaction_type === 'thumbs_down'),
  );

  return { undoneOperations, reversedFeatures, reversedNegativeFeedback };
}

function toState(row: RawArticleState): ArticleState {
  const thumbsUp = Boolean(row.thumbs_up);
  const thumbsDown = Boolean(row.thumbs_down);
  const rejected = Boolean(row.rejected) || thumbsDown;
  return {
    read: Boolean(row.read),
    readAt: row.read_at === null ? null : Number(row.read_at),
    saved: Boolean(row.saved),
    savedAt: row.saved_at === null ? null : Number(row.saved_at),
    hidden: Boolean(row.hidden),
    hiddenAt: row.hidden_at === null ? null : Number(row.hidden_at),
    thumbsUp,
    boosted: Boolean(row.boosted) && thumbsUp && !rejected,
    thumbsDown,
    rejected,
    rejectedAt: row.rejected_at === null ? null : Number(row.rejected_at),
    stateVersion: Number(row.state_version || 0),
  };
}

function getStatesMap(articleIds: string[]): Map<string, ArticleState> {
  const rows = selectByIdsInChunks<RawArticleState>(
    articleIds,
    (placeholders) => `
      SELECT id, read, read_at, saved, saved_at, hidden, hidden_at,
             thumbs_up, boosted, thumbs_down, rejected, rejected_at, state_version
      FROM articles WHERE id IN (${placeholders})
    `,
    [],
    SELECT_IN_CHUNK_SIZE,
  );
  return new Map(rows.map((row) => [row.id, toState(row)]));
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
      after.boosted = false;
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
      after.boosted = false;
      break;
    case 'boost':
      after.thumbsUp = true;
      after.boosted = true;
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
      boosted:
        typeof parsed.boosted === 'boolean' &&
        parsed.thumbsUp &&
        !parsed.rejected &&
        !parsed.thumbsDown
          ? parsed.boosted
          : false,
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
    hide: [
      'hide',
      'unhide',
      'unreject',
      'restore',
      'thumbs_down',
      'reject',
      'boost',
    ],
    thumbs_up: ['thumbs_up', 'unthumbs_up', 'boost', 'thumbs_down', 'reject'],
    reject: ['thumbs_down', 'reject', 'unreject', 'unhide', 'restore', 'boost'],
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
    if (before.thumbsUp !== after.thumbsUp || before.boosted !== after.boosted)
      domains.add('thumbs_up');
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

  const mergeLatestRows = (
    rows: Array<{ article_id: string; latest: number | null }>,
  ): void => {
    for (const row of rows) {
      latestById.set(
        row.article_id,
        Math.max(latestById.get(row.article_id) || 0, Number(row.latest || 0)),
      );
    }
  };

  const db = getDb();
  forEachChunk(uniqueIds, SELECT_IN_CHUNK_SIZE, (chunk) => {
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
      mergeLatestRows(historyRows);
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
                      ${interactionMetadataFieldSql('queued_at')},
                      timestamp
                    )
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
      }>;
      mergeLatestRows(interactionRows);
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
      mergeLatestRows(clearedRows);
    }
  });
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
  forEachChunk(updates, ARTICLE_UPDATE_CHUNK_SIZE, (chunk) => {
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const params: Array<string | number | null> = chunk.flatMap((item) => [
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
    ]);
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
    const params = chunk.flatMap((row) => [
      row.id,
      row.operationId,
      row.idempotencyKey,
      row.articleId,
      row.action,
      row.beforeState,
      row.afterState,
      row.createdAt,
    ]);
    db.prepare(
      `INSERT INTO article_state_history
         (id, operation_id, idempotency_key, article_id, action, before_state, after_state, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  });
}

function insertOperationInteractions(input: {
  items: StateChange[];
  interactionType: string;
  operationId: string;
  idempotencyKey: string;
  now: number;
  queuedAt?: number;
  extraForIndex: (
    change: StateChange,
    index: number,
  ) => Record<string, unknown>;
}): void {
  insertInteractionsBatch(
    input.items.map((change, index) => ({
      id: crypto.randomUUID(),
      articleId: change.articleId,
      interactionType: input.interactionType,
      timestamp: input.now,
      metadata: interactionMetadata(input.operationId, input.idempotencyKey, {
        ...(input.queuedAt !== undefined ? { queued_at: input.queuedAt } : {}),
        ...input.extraForIndex(change, index),
      }),
    })),
  );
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

    const hiddenArticleIds = articleIds.filter(
      (id) => beforeStates.get(id)?.hidden,
    );
    const explicitlyHiddenIds =
      input.action === 'hide' && hiddenArticleIds.length > 0
        ? getExplicitlyHiddenArticleIds(hiddenArticleIds)
        : new Set<string>();
    const activelyHiddenIds =
      input.action === 'thumbs_up' && hiddenArticleIds.length > 0
        ? getActivelyHiddenArticleIds(hiddenArticleIds)
        : new Set<string>();
    const isUnreadRollbackCandidate =
      input.action === 'unread' ||
      (input.action === 'state_change' &&
        input.patch?.read === false &&
        input.patch?.hidden === undefined);
    const hideReasons =
      isUnreadRollbackCandidate && hiddenArticleIds.length > 0
        ? getArticleHideReasonsMap(hiddenArticleIds)
        : new Map<string, string>();

    const openHideClearedIds: string[] = [];

    const planned = articleIds.map((articleId) => {
      const before = beforeStates.get(articleId)!;
      const next = stateAfterAction(
        before,
        input.action,
        stateTimestamp,
        input.patch,
      );
      // A model or hide-on-open may already have set hidden=1. A user's
      // explicit Hide still needs a reversible state change so its preference
      // delta and heuristic penalty are recorded independently, unless the
      // article is already rejected.
      if (
        input.action === 'hide' &&
        before.hidden &&
        !before.rejected &&
        !before.thumbsDown &&
        !explicitlyHiddenIds.has(articleId)
      ) {
        next.hiddenAt = Math.max(stateTimestamp, (before.hiddenAt ?? 0) + 1);
      }
      // Thumbs-up clears hidden state when it came solely from rejection,
      // preference-model auto-hide, or stale state, while preserving manual
      // hides, hide-on-open, and feed-cleared hides.
      if (
        input.action === 'thumbs_up' &&
        before.hidden &&
        !activelyHiddenIds.has(articleId)
      ) {
        next.hidden = false;
        next.hiddenAt = null;
      }
      // Marking an open-hidden article unread rolls back the automatic
      // hide-on-open so the unread article returns to the visible feed.
      if (
        isUnreadRollbackCandidate &&
        before.hidden &&
        hideReasons.get(articleId) === 'hide_on_open'
      ) {
        next.hidden = false;
        next.hiddenAt = null;
        openHideClearedIds.push(articleId);
      }
      const changed = !sameState(before, next);
      return { articleId, before, next, changed };
    });

    const pendingUpdates: ArticleStateUpdateRow[] = [];
    const changedLookupIds: string[] = [];
    for (const item of planned) {
      if (!item.changed) continue;
      changedLookupIds.push(item.articleId);
      pendingUpdates.push({
        id: item.articleId,
        state: item.next,
        clearClearedAt: !item.next.hidden || input.action === 'reject' ? 1 : 0,
      });
    }

    batchUpdateArticles(pendingUpdates, now);
    if (openHideClearedIds.length > 0) {
      batchMarkOpenAutoHideUndone(openHideClearedIds, operationId, now);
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
    if (ARTICLE_STATE_ACTIONS.includes(input.action as ArticleStateAction)) {
      const actionName = input.action as ArticleStateAction;
      for (const change of output) {
        if (!change.changed) continue;
        const superseded = actionsSupersededByAction(
          actionName,
          change.before,
          change.after,
        );
        if (!superseded.length) continue;
        supersededByArticle.set(change.articleId, superseded);
      }
    }
    const {
      undoneOperations,
      reversedFeatures,
      reversedNegativeFeedback: initialReversedNegativeFeedback,
    } = reverseSupersededInteractionsBatch(
      supersededByArticle,
      operationId,
      now,
    );
    let reversedNegativeFeedback = initialReversedNegativeFeedback;

    const changedItems = output.filter((change) => change.changed);
    const changedArticleIds = changedItems.map((change) => change.articleId);

    const feedbackType =
      input.action === 'reject'
        ? 'thumbs_down'
        : input.action === 'thumbs_up' ||
            input.action === 'boost' ||
            input.action === 'save' ||
            input.action === 'hide' ||
            input.action === 'read'
          ? input.action
          : null;
    if (feedbackType && changedArticleIds.length) {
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
        includeFeedSiblings: feedbackType !== 'read',
        allowAutoHideReconcileUnhide: reversedNegativeFeedback,
        wakePoller: false,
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
      if (changedItems.length) {
        insertOperationInteractions({
          items: changedItems,
          interactionType: input.action,
          operationId,
          idempotencyKey,
          now,
          queuedAt: input.queuedAt,
          extraForIndex: (change) => ({
            undo_of_operation_ids: undoneOperations.get(change.articleId) || [],
          }),
        });
        const refresh = refreshRankingAfterReversal({
          articleIds: changedArticleIds,
          changedFeatureKeys: [...reversedFeatures],
          visibleArticleIds: input.visibleArticleIds,
          includeFeedSiblings: input.action !== 'unread',
          allowAutoHideReconcileUnhide: reversedNegativeFeedback,
          wakePoller: false,
        });
        shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
      }
    } else if (input.action === 'state_change') {
      if (changedItems.length) {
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
            patchActions.push('read', 'open');
          if (
            (change.before.thumbsUp || change.before.boosted) &&
            !change.after.thumbsUp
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
        reversedNegativeFeedback ||= patchReversal.reversedNegativeFeedback;
        for (const key of patchReversal.reversedFeatures) {
          reversedFeatures.add(key);
        }

        const positiveFeedbackByType = new Map<
          'read' | 'save' | 'hide' | 'thumbs_down',
          StateChange[]
        >();
        const pushFeedback = (
          type: 'read' | 'save' | 'hide' | 'thumbs_down',
          change: StateChange,
        ) => {
          const list = positiveFeedbackByType.get(type);
          if (list) list.push(change);
          else positiveFeedbackByType.set(type, [change]);
        };
        for (const change of changedItems) {
          if (!change.before.rejected && change.after.rejected) {
            pushFeedback('thumbs_down', change);
          } else if (!change.before.hidden && change.after.hidden) {
            pushFeedback('hide', change);
          }
          if (!change.before.saved && change.after.saved) {
            pushFeedback('save', change);
          }
          if (!change.before.read && change.after.read) {
            pushFeedback('read', change);
          }
        }

        const hasExplicitPatchMutation = changedItems.some(
          (change) =>
            change.before.saved !== change.after.saved ||
            change.before.hidden !== change.after.hidden ||
            change.before.rejected !== change.after.rejected ||
            change.before.thumbsUp !== change.after.thumbsUp ||
            change.before.thumbsDown !== change.after.thumbsDown ||
            change.before.boosted !== change.after.boosted,
        );

        if (positiveFeedbackByType.size > 0) {
          for (const [fbType, fbChanges] of positiveFeedbackByType) {
            const refresh = refreshRankingAfterFeedback({
              articleIds: fbChanges.map((item) => item.articleId),
              type: fbType,
              visibleArticleIds: input.visibleArticleIds,
              operationId,
              idempotencyKey,
              queuedAt: input.queuedAt,
              extraFeatureKeys: [...reversedFeatures],
              includeFeedSiblings:
                fbType !== 'read' || hasExplicitPatchMutation,
              allowAutoHideReconcileUnhide: reversedNegativeFeedback,
              wakePoller: false,
            });
            shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
          }
        } else {
          const preserveHiddenIds = changedItems
            .filter((change) => change.after.hidden)
            .map((change) => change.articleId);
          const refresh = refreshRankingAfterReversal({
            articleIds: changedArticleIds,
            changedFeatureKeys: [...reversedFeatures],
            visibleArticleIds: input.visibleArticleIds,
            includeFeedSiblings: hasExplicitPatchMutation,
            preserveHiddenArticleIds: preserveHiddenIds,
            allowAutoHideReconcileUnhide: reversedNegativeFeedback,
            wakePoller: false,
          });
          shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
        }
      }
    }
    return output;
  })();

  if (shouldWakePoller) {
    wakePoller();
  }

  const webhookType = articleWebhookEventForAction(input.action);
  if (webhookType) {
    const webhookArticleIds = changes
      .filter(
        (change) =>
          change.changed &&
          (webhookType !== 'article.thumbs_up' || change.after.thumbsUp),
      )
      .map((change) => change.articleId);
    dispatchArticleWebhooks(webhookArticleIds, webhookType, now);
  }
  return { operationId, idempotencyKey, idempotent: false, changes };
}

function markOperationInteractionsUndoneBatch(
  operationsByArticle: Map<string, string>,
  undoOperationId: string,
  now: number,
): string[] {
  if (operationsByArticle.size === 0) return [];
  const articleIds = [...operationsByArticle.keys()];
  const matchedEvents = fetchActiveInteractionsForArticles(articleIds).filter(
    (row) => row.op_id && operationsByArticle.get(row.article_id) === row.op_id,
  );
  return retractInteractionEvents(matchedEvents, now, undoOperationId);
}

function restoreInteractionsUndoneByBatch(
  operationsByArticle: Map<string, string>,
): string[] {
  if (operationsByArticle.size === 0) return [];
  const articleIds = [...operationsByArticle.keys()];
  const db = getDb();
  const candidateRows = selectByIdsInChunks<{
    id: string;
    article_id: string;
    interaction_type: string;
    timestamp: number;
    metadata: string | null;
    undo_op_id: string;
  }>(
    articleIds,
    (placeholders) => `
      SELECT id, article_id, interaction_type, timestamp, metadata,
             COALESCE(${interactionMetadataFieldSql('undo_operation_id')}, '') AS undo_op_id
      FROM user_interactions
      WHERE article_id IN (${placeholders})
        AND ${interactionMetadataFieldSql('undo_operation_id')} IS NOT NULL
      ORDER BY rowid ASC`,
    [],
    SELECT_IN_CHUNK_SIZE,
  );
  const matchedRows = candidateRows.filter(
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
    'open',
    'thumbs_up',
    'boost',
  ]);

  const parsedMetas = matchedRows.map((row) =>
    parseInteractionMetadata(row.metadata),
  );
  const deltaRestoreIndices: number[] = [];
  const deltaRestoreEvents: Array<{ deltas: unknown; timestamp: number }> = [];
  const fallbackLearnIndices: number[] = [];
  const fallbackLearnItems: Array<{
    articleId: string;
    type: InteractionType;
  }> = [];

  matchedRows.forEach((row, index) => {
    const metadata = parsedMetas[index];
    if (
      Boolean(metadata.auto) ||
      Boolean(metadata.training_reset_at) ||
      !reversibleTypes.has(row.interaction_type as InteractionType)
    ) {
      return;
    }
    if (Array.isArray(metadata.preference_deltas)) {
      deltaRestoreIndices.push(index);
      deltaRestoreEvents.push({
        deltas: metadata.preference_deltas,
        timestamp: Number(row.timestamp),
      });
    } else {
      fallbackLearnIndices.push(index);
      fallbackLearnItems.push({
        articleId: row.article_id,
        type: row.interaction_type as InteractionType,
      });
    }
  });

  const changedFeatureKeys = new Set<string>();
  const deltasByRowIndex = new Map<number, unknown>();

  if (deltaRestoreEvents.length > 0) {
    const restored = restorePreferenceMemoryDeltasBatch(deltaRestoreEvents);
    for (const key of restored.changedFeatureKeys) {
      changedFeatureKeys.add(key);
    }
    deltaRestoreIndices.forEach((rowIndex, eventIdx) => {
      deltasByRowIndex.set(
        rowIndex,
        restored.restoredDeltasByEvent[eventIdx] ?? [],
      );
    });
  }

  if (fallbackLearnItems.length > 0) {
    const learned = updatePreferenceMemoryFromInteractions(fallbackLearnItems);
    for (const key of learned.changedFeatureKeys) {
      changedFeatureKeys.add(key);
    }
    fallbackLearnIndices.forEach((rowIndex, itemIdx) => {
      deltasByRowIndex.set(rowIndex, learned.deltasByItem[itemIdx] || []);
    });
  }

  const metadataUpdates = matchedRows.map((row, index) => {
    const metadata = parsedMetas[index];
    delete metadata.undone_at;
    delete metadata.undo_operation_id;
    if (Boolean(metadata.auto) || Boolean(metadata.training_reset_at)) {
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

  return [...changedFeatureKeys];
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
  const visibleArticleIds =
    typeof input === 'string' ? undefined : input.visibleArticleIds;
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
  const restoredArticleIds = db.transaction(() => {
    const activeRows = rows.filter((row) => row.undone_at === null);
    const currentStates = getStatesMap(activeRows.map((row) => row.article_id));

    const restored: string[] = [];
    const changedRestored: string[] = [];
    const preserveHiddenArticleIds: string[] = [];
    const historyIdsToMarkUndone: string[] = [];
    const pendingArticleRestores: ArticleStateUpdateRow[] = [];
    const operationsByArticle = new Map<string, string>();
    const reversedFeatures = new Set<string>();
    let canUnhideSiblings = false;
    let hasExplicitPreferenceUndo = false;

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
      if (before.hidden) {
        preserveHiddenArticleIds.push(row.article_id);
      }
      currentStates.set(row.article_id, {
        ...before,
        stateVersion: current.stateVersion + 1,
      });
      historyIdsToMarkUndone.push(row.id);
      if (
        row.action !== 'read' &&
        row.action !== 'unread' &&
        (row.action !== 'state_change' ||
          before.saved !== after.saved ||
          before.hidden !== after.hidden ||
          before.rejected !== after.rejected ||
          before.thumbsUp !== after.thumbsUp ||
          before.thumbsDown !== after.thumbsDown ||
          before.boosted !== after.boosted)
      ) {
        hasExplicitPreferenceUndo = true;
      }
      if (
        row.action === 'reject' ||
        row.action === 'hide' ||
        (row.action === 'state_change' &&
          ((!before.hidden && after.hidden) ||
            (!before.rejected && after.rejected)))
      ) {
        canUnhideSiblings = true;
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

    for (const key of markOperationInteractionsUndoneBatch(
      operationsByArticle,
      undoOperationId,
      now,
    )) {
      reversedFeatures.add(key);
    }
    for (const key of restoreInteractionsUndoneByBatch(operationsByArticle)) {
      reversedFeatures.add(key);
    }

    if (changedRestored.length) {
      const refresh = refreshRankingAfterReversal({
        articleIds: changedRestored,
        changedFeatureKeys: [...reversedFeatures],
        visibleArticleIds,
        includeFeedSiblings: hasExplicitPreferenceUndo,
        preserveHiddenArticleIds,
        allowAutoHideReconcileUnhide: canUnhideSiblings,
        wakePoller: false,
      });
      shouldWakePoller ||= refresh.enabledArticleIds.length > 0;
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
  return buildArticleHideReasonSql(alias, { fallbackForUnmatched: true });
}

export function buildOptionalHideReasonExpression(alias: string): string {
  return buildArticleHideReasonSql(alias);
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
  const rowWhereParts = [
    'a.cleared_at IS NULL',
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)',
    ...(baseRowCondition !==
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)'
      ? [baseRowCondition]
      : []),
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
             thumbs_up, boosted, thumbs_down, rejected, rejected_at, state_version,
             state_changed_at, hide_reason
      FROM (
        SELECT a.id, a.title, a.url, a.feed_id,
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
