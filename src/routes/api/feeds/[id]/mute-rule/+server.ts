import type { RequestHandler } from './$types';
import type Database from 'better-sqlite3';
import { applyArticleState } from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedExists } from '#lib/server/feed-management.ts';
import {
  appendFeedMuteRule,
  applyFeedMuteRuleToArticles,
  removeFeedMuteRule,
  sanitizeMuteRuleValue,
  type FilterRuleArticleInput,
  type MuteRuleField,
} from '#lib/server/feed/filter-rules.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';

const SQLITE_IN_CHUNK_SIZE = 500;

function parseMuteField(value: unknown): MuteRuleField | null {
  return value === 'author' || value === 'tag' ? value : null;
}

function parseHiddenArticleIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

function isMatchingFilterRuleHideMetadata(
  rawMetadata: string | null,
  expectedRuleLower: string,
): boolean {
  if (!rawMetadata) return false;
  try {
    const parsed = JSON.parse(rawMetadata) as Record<string, unknown>;
    return (
      parsed.auto === true &&
      parsed.reason === 'filter_rule' &&
      parsed.rule_type === 'block' &&
      parsed.rule_scope === 'feed' &&
      typeof parsed.matched_rule === 'string' &&
      parsed.matched_rule.trim().toLowerCase() === expectedRuleLower
    );
  } catch {
    return false;
  }
}

/**
 * Only restore articles whose current hidden state is still attributable to
 * this feed's matching filter-rule auto-hide, so a stale Undo cannot overwrite
 * a later manual hide, reject, hide-on-open, or different filter-rule hide.
 */
function findRestorableMuteRuleArticleIds(
  db: Database.Database,
  feedId: string,
  rule: string,
  hiddenArticleIds: readonly string[],
): string[] {
  if (hiddenArticleIds.length === 0) return [];

  const expectedRuleLower = rule.trim().toLowerCase();
  const latestHideDomainStmt = db.prepare(
    `SELECT interaction_type, timestamp, metadata
     FROM user_interactions
     WHERE article_id = ?
       AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'thumbs_down', 'boost')
       AND COALESCE(json_extract(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.undone_at'
       ), 0) = 0
     ORDER BY timestamp DESC, rowid DESC
     LIMIT 1`,
  );

  const restoreIds: string[] = [];
  for (
    let offset = 0;
    offset < hiddenArticleIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = hiddenArticleIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const candidates = db
      .prepare(
        `SELECT id, hidden_at
         FROM articles
         WHERE feed_id = ?
           AND hidden = 1
           AND rejected = 0
           AND thumbs_down = 0
           AND id IN (${placeholders})`,
      )
      .all(feedId, ...chunk) as Array<{ id: string; hidden_at: number | null }>;

    for (const candidate of candidates) {
      const latest = latestHideDomainStmt.get(candidate.id) as
        | {
            interaction_type: string;
            timestamp: number;
            metadata: string | null;
          }
        | undefined;
      if (!latest || latest.interaction_type !== 'hide') continue;
      if (candidate.hidden_at !== latest.timestamp) continue;
      if (
        !isMatchingFilterRuleHideMetadata(latest.metadata, expectedRuleLower)
      ) {
        continue;
      }
      restoreIds.push(candidate.id);
    }
  }

  return restoreIds;
}

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feed = getFeedExists(params.id);
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const field = parseMuteField(body.field);
  if (!field) {
    return Response.json(
      { error: 'field must be "author" or "tag"', field: 'field' },
      { status: 400 },
    );
  }

  if (typeof body.value !== 'string') {
    return Response.json(
      { error: 'value must be a non-empty string', field: 'value' },
      { status: 400 },
    );
  }

  const sanitizedValue = sanitizeMuteRuleValue(body.value);
  if (!sanitizedValue) {
    return Response.json(
      { error: 'value must be a non-empty string', field: 'value' },
      { status: 400 },
    );
  }

  const db = getDb();
  const now = Date.now();

  const txResult = db.transaction(() => {
    const feedRow = db
      .prepare(
        `SELECT block_rules, keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules
         FROM feeds WHERE id = ?`,
      )
      .get(params.id) as
      | {
          block_rules: string | null;
          keep_rules: string | null;
          mark_read_rules: string | null;
          auto_save_rules: string | null;
          auto_tag_rules: string | null;
        }
      | undefined;
    if (!feedRow) {
      return { status: 'not_found' as const };
    }

    const appended = appendFeedMuteRule(
      {
        blockRules: feedRow.block_rules,
        keepRules: feedRow.keep_rules,
        markReadRules: feedRow.mark_read_rules,
        autoSaveRules: feedRow.auto_save_rules,
        autoTagRules: feedRow.auto_tag_rules,
      },
      field,
      sanitizedValue,
    );
    if (!appended.valid) {
      return {
        status: 'invalid' as const,
        error: appended.error,
        field: appended.field,
      };
    }

    if (appended.added) {
      db.prepare(
        'UPDATE feeds SET block_rules = ?, updated_at = ? WHERE id = ?',
      ).run(appended.blockRules, now, params.id);
    }

    const unreadVisibleArticles = db
      .prepare(
        `SELECT id, title, author, summary, url, categories
         FROM articles
         WHERE feed_id = ? AND hidden = 0 AND read = 0`,
      )
      .all(params.id) as FilterRuleArticleInput[];

    const hiddenIds = applyFeedMuteRuleToArticles(
      db,
      params.id,
      field,
      sanitizedValue,
      unreadVisibleArticles,
      { now },
    );
    const hiddenArticleIds = [...hiddenIds];

    if (appended.added || hiddenArticleIds.length > 0) {
      bumpServerStateRevision(db, now);
    }

    return {
      status: 'ok' as const,
      rule: appended.rule,
      added: appended.added,
      hiddenArticleIds,
    };
  })();

  if (txResult.status === 'not_found') {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }
  if (txResult.status === 'invalid') {
    return Response.json(
      { error: txResult.error, field: txResult.field },
      { status: 400 },
    );
  }

  return Response.json({
    success: true,
    rule: txResult.rule,
    added: txResult.added,
    hiddenArticleIds: txResult.hiddenArticleIds,
  });
};

export const DELETE: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feed = getFeedExists(params.id);
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const field = parseMuteField(body.field);
  if (!field) {
    return Response.json(
      { error: 'field must be "author" or "tag"', field: 'field' },
      { status: 400 },
    );
  }

  if (typeof body.value !== 'string') {
    return Response.json(
      { error: 'value must be a non-empty string', field: 'value' },
      { status: 400 },
    );
  }

  const sanitizedValue = sanitizeMuteRuleValue(body.value);
  if (!sanitizedValue) {
    return Response.json(
      { error: 'value must be a non-empty string', field: 'value' },
      { status: 400 },
    );
  }

  if (body.added !== undefined && typeof body.added !== 'boolean') {
    return Response.json(
      { error: 'added must be a boolean', field: 'added' },
      { status: 400 },
    );
  }
  const shouldRemoveRule = body.added === true;

  const hiddenArticleIds = parseHiddenArticleIds(body.hiddenArticleIds);
  if (hiddenArticleIds === null) {
    return Response.json(
      {
        error: 'hiddenArticleIds must be an array of strings',
        field: 'hiddenArticleIds',
      },
      { status: 400 },
    );
  }

  const db = getDb();
  const now = Date.now();

  const txResult = db.transaction(() => {
    const feedRow = db
      .prepare('SELECT block_rules FROM feeds WHERE id = ?')
      .get(params.id) as { block_rules: string | null } | undefined;
    if (!feedRow) {
      return { status: 'not_found' as const };
    }

    const rule = `${field}:${sanitizedValue}`;
    let removed = false;
    if (shouldRemoveRule) {
      const removal = removeFeedMuteRule(
        feedRow.block_rules,
        field,
        sanitizedValue,
      );
      if (removal.removed) {
        db.prepare(
          'UPDATE feeds SET block_rules = ?, updated_at = ? WHERE id = ?',
        ).run(removal.blockRules, now, params.id);
        removed = true;
      }
    }

    const restoreIds = findRestorableMuteRuleArticleIds(
      db,
      params.id,
      rule,
      hiddenArticleIds,
    );

    if (removed && restoreIds.length === 0) {
      bumpServerStateRevision(db, now);
    }

    return {
      status: 'ok' as const,
      rule,
      removed,
      restoreIds,
    };
  })();

  if (txResult.status === 'not_found') {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  let restoredArticleIds: string[] = [];
  if (txResult.restoreIds.length > 0) {
    const mutation = applyArticleState({
      articleIds: txResult.restoreIds,
      action: 'unhide',
    });
    restoredArticleIds = mutation.changes
      .filter((change) => change.changed && !change.after.hidden)
      .map((change) => change.articleId);
    if (txResult.removed && restoredArticleIds.length === 0) {
      bumpServerStateRevision(db, now);
    }
  }

  return Response.json({
    success: true,
    rule: txResult.rule,
    removed: txResult.removed,
    restoredArticleIds,
    restoredCount: restoredArticleIds.length,
  });
};
