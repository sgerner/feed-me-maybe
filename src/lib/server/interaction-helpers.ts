import { getDb } from '#lib/server/db/index.ts';
import { dispatchWebhookEvent } from '#lib/server/webhooks.ts';

export type InteractionMetadataField =
  | 'operation_id'
  | 'undone_at'
  | 'undo_operation_id'
  | 'auto'
  | 'reason'
  | 'queued_at';

export type HideDecisionAction =
  'hide' | 'unhide' | 'restore' | 'unreject' | 'boost';

export type HideInteractionManualFilter = 'non_auto' | 'auto_is_null' | 'any';

export type ArticleInteractionWebhookType =
  'article.read' | 'article.saved' | 'article.thumbs_up';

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

export function dispatchArticleWebhooks(
  articleIds: readonly string[],
  type: ArticleInteractionWebhookType | null,
  timestamp: number,
): void {
  if (!type || !articleIds.length) return;
  const selectArticle = getDb().prepare('SELECT * FROM articles WHERE id = ?');
  for (const articleId of articleIds) {
    const article = selectArticle.get(articleId);
    if (article) {
      void dispatchWebhookEvent({
        type,
        timestamp,
        payload: { article },
      });
    }
  }
}
