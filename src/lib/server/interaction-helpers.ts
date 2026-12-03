import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { dispatchWebhookEvent } from '#lib/server/webhooks.ts';

export type InteractionMetadataField =
  | 'operation_id'
  | 'undone_at'
  | 'undo_operation_id'
  | 'auto'
  | 'reason'
  | 'queued_at'
  | 'training_reset_at'
  | 'preference_deltas';

export type HideDecisionAction =
  'hide' | 'unhide' | 'restore' | 'unreject' | 'boost';

export const HIDE_DECISION_ACTIONS: readonly HideDecisionAction[] = [
  'hide',
  'unhide',
  'restore',
  'unreject',
  'boost',
];

export type ArticleHideReason =
  'rejected' | 'manual_hide' | 'preference_model' | 'hide_on_open';

export type HideInteractionManualFilter = 'non_auto' | 'auto_is_null' | 'any';

export type ArticleInteractionWebhookType =
  'article.read' | 'article.saved' | 'article.thumbs_up';

export type InteractionInsertItem = {
  id?: string;
  articleId: string;
  interactionType: string;
  timestamp: number;
  metadata: string;
};

const SELECT_IN_CHUNK_SIZE = 500;
const UPDATE_IN_CHUNK_SIZE = 400;
const INTERACTION_INSERT_CHUNK_SIZE = 150;
const ALLOWED_WEBHOOK_EVENTS = new Set([
  'article.saved',
  'article.read',
  'article.thumbs_up',
  'article.ingested',
]);

export function parseInteractionMetadata(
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

export function safeInteractionMetadataSql(column = 'metadata'): string {
  return `CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END`;
}

export function interactionMetadataFieldSql(
  field: InteractionMetadataField,
  column = 'metadata',
): string {
  return `json_extract(${safeInteractionMetadataSql(column)}, '$.${field}')`;
}

export function interactionActiveSql(
  column = 'metadata',
  mode: 'coalesce_zero' | 'is_null' = 'coalesce_zero',
): string {
  const undoneAtExpr = interactionMetadataFieldSql('undone_at', column);
  return mode === 'is_null'
    ? `${undoneAtExpr} IS NULL`
    : `COALESCE(${undoneAtExpr}, 0) = 0`;
}

export function interactionNotTrainingResetSql(column = 'metadata'): string {
  return `${interactionMetadataFieldSql('training_reset_at', column)} IS NULL`;
}

export function buildArticleHideReasonSql(
  articleAlias: string,
  options?: { fallbackForUnmatched?: boolean },
): string {
  const prefix = articleAlias ? `${articleAlias}.` : '';
  const articleIdExpr = `${prefix}id`;
  const latestExplicitHideSubquery = buildLatestHideInteractionSubquery({
    articleIdExpr,
    actions: HIDE_DECISION_ACTIONS,
    manualHideFilter: 'non_auto',
  });
  const latestClassifiedHideSubquery = buildLatestHideInteractionSubquery({
    articleIdExpr,
    actions: HIDE_DECISION_ACTIONS,
    manualHideFilter: 'any',
    selectExpr: `CASE
      WHEN ui.interaction_type != 'hide' OR COALESCE(${interactionMetadataFieldSql('auto', 'ui.metadata')}, 0) = 0 THEN 'manual_hide'
      WHEN ${interactionMetadataFieldSql('reason', 'ui.metadata')} = 'preference_model' THEN 'preference_model'
      ELSE 'hide_on_open'
    END`,
  });
  const notHiddenBranch = options?.fallbackForUnmatched
    ? ''
    : `\n    WHEN COALESCE(${prefix}hidden, 0) = 0 THEN NULL`;
  return `CASE
    WHEN COALESCE(${prefix}rejected, 0) = 1 OR COALESCE(${prefix}thumbs_down, 0) = 1 THEN 'rejected'${notHiddenBranch}
    WHEN COALESCE((${latestExplicitHideSubquery}), '') = 'hide' THEN 'manual_hide'
    ELSE COALESCE((${latestClassifiedHideSubquery}), 'manual_hide')
  END`;
}

export function interactionSetMetadataSql(
  fields: readonly InteractionMetadataField[],
  column = 'metadata',
): string {
  const assignments = fields.map((field) => `'$.${field}', ?`).join(', ');
  return `json_set(${safeInteractionMetadataSql(column)}, ${assignments})`;
}

export function buildLatestHideInteractionSubquery(options: {
  articleIdExpr: string;
  actions: readonly HideDecisionAction[];
  manualHideFilter?: HideInteractionManualFilter;
  selectExpr?: string;
}): string {
  const actionList = options.actions.map((action) => `'${action}'`).join(', ');
  const manualFilter = options.manualHideFilter ?? 'non_auto';
  const manualClause =
    manualFilter === 'any'
      ? ''
      : manualFilter === 'auto_is_null'
        ? `\n      AND (ui.interaction_type != 'hide' OR ${interactionMetadataFieldSql('auto', 'ui.metadata')} IS NULL)`
        : `\n      AND (ui.interaction_type != 'hide' OR COALESCE(${interactionMetadataFieldSql('auto', 'ui.metadata')}, 0) = 0)`;
  const selectExpr = options.selectExpr ?? 'ui.interaction_type';
  return `SELECT ${selectExpr}
    FROM user_interactions ui
    WHERE ui.article_id = ${options.articleIdExpr}
      AND ui.interaction_type IN (${actionList})${manualClause}
      AND ${interactionActiveSql('ui.metadata')}
    ORDER BY ui.timestamp DESC, ui.rowid DESC
    LIMIT 1`;
}

export function buildActiveModelAutoHidePredicateSql(
  tableAlias?: string,
): string {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  const metaColumn = `${prefix}metadata`;
  return `${prefix}interaction_type = 'hide'
    AND COALESCE(${interactionMetadataFieldSql('auto', metaColumn)}, 0) = 1
    AND ${interactionMetadataFieldSql('reason', metaColumn)} = 'preference_model'
    AND ${interactionActiveSql(metaColumn)}`;
}

export function buildActiveNonModelHidePredicateSql(tableAlias = 'ui'): string {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  const metaColumn = `${prefix}metadata`;
  return `${prefix}interaction_type = 'hide'
    AND ${interactionActiveSql(metaColumn)}
    AND (
      ${interactionMetadataFieldSql('auto', metaColumn)} IS NULL
      OR ${interactionMetadataFieldSql('reason', metaColumn)} IS NULL
      OR ${interactionMetadataFieldSql('reason', metaColumn)} != 'preference_model'
    )`;
}

export function forEachChunk<T>(
  items: readonly T[],
  chunkSize: number,
  fn: (chunk: T[]) => void,
): void {
  for (let offset = 0; offset < items.length; offset += chunkSize) {
    fn(items.slice(offset, offset + chunkSize));
  }
}

export function selectByIdsInChunks<Row>(
  ids: readonly string[],
  buildSql: (placeholders: string) => string,
  extraParams: readonly unknown[] = [],
  chunkSize = SELECT_IN_CHUNK_SIZE,
  db: Database.Database = getDb(),
): Row[] {
  const uniqueIds = [...new Set(ids)].filter(Boolean);
  if (!uniqueIds.length) return [];
  const results: Row[] = [];
  forEachChunk(uniqueIds, chunkSize, (chunk) => {
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(buildSql(placeholders))
      .all(...chunk, ...extraParams) as Row[];
    results.push(...rows);
  });
  return results;
}

export function insertInteractionsBatch(
  rows: readonly InteractionInsertItem[],
  db: Database.Database = getDb(),
): void {
  if (!rows.length) return;
  forEachChunk(rows, INTERACTION_INSERT_CHUNK_SIZE, (chunk) => {
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id ?? crypto.randomUUID(),
      row.articleId,
      row.interactionType,
      row.timestamp,
      row.metadata,
    ]);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ${valuesSql}`,
    ).run(...params);
  });
}

export function markInteractionsUndone(
  interactionIds: readonly string[],
  now: number,
  undoOperationId?: string,
  db: Database.Database = getDb(),
): void {
  if (!interactionIds.length) return;
  const hasUndoOp = undoOperationId !== undefined;
  const setMetadataExpr = interactionSetMetadataSql(
    hasUndoOp ? ['undone_at', 'undo_operation_id'] : ['undone_at'],
  );
  forEachChunk(interactionIds, UPDATE_IN_CHUNK_SIZE, (chunk) => {
    const params: Array<string | number> = hasUndoOp
      ? [now, undoOperationId, ...chunk]
      : [now, ...chunk];
    db.prepare(
      `UPDATE user_interactions
       SET metadata = ${setMetadataExpr}
       WHERE id IN (${chunk.map(() => '?').join(', ')})`,
    ).run(...params);
  });
}

export function articleWebhookEventForAction(
  action: string,
): ArticleInteractionWebhookType | null {
  switch (action) {
    case 'read':
    case 'open':
      return 'article.read';
    case 'save':
      return 'article.saved';
    case 'thumbs_up':
    case 'boost':
      return 'article.thumbs_up';
    default:
      return null;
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

export function dispatchArticleWebhooks(
  articleIds: readonly string[],
  type: ArticleInteractionWebhookType | null,
  timestamp: number,
): void {
  if (!type || !articleIds.length || !hasEnabledWebhookForEvent(type)) return;
  const rows = selectByIdsInChunks<Record<string, unknown>>(
    articleIds,
    (placeholders) => `SELECT * FROM articles WHERE id IN (${placeholders})`,
    [],
    SELECT_IN_CHUNK_SIZE,
  );
  const articlesById = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (typeof row.id === 'string') {
      articlesById.set(row.id, row);
    }
  }
  for (const articleId of articleIds) {
    const article = articlesById.get(articleId);
    if (article) {
      void dispatchWebhookEvent({
        type,
        timestamp,
        payload: { article },
      });
    }
  }
}
