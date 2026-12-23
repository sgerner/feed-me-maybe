import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedExists } from '#lib/server/feed-management.ts';
import {
  appendFeedMuteRule,
  applyFeedFilterRulesToArticles,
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
      .prepare('SELECT block_rules, keep_rules FROM feeds WHERE id = ?')
      .get(params.id) as
      { block_rules: string | null; keep_rules: string | null } | undefined;
    if (!feedRow) {
      return { status: 'not_found' as const };
    }

    const appended = appendFeedMuteRule(
      { blockRules: feedRow.block_rules, keepRules: feedRow.keep_rules },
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

    const hiddenIds = applyFeedFilterRulesToArticles(
      db,
      params.id,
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

    const restoredArticleIds: string[] = [];
    for (
      let offset = 0;
      offset < hiddenArticleIds.length;
      offset += SQLITE_IN_CHUNK_SIZE
    ) {
      const chunk = hiddenArticleIds.slice(
        offset,
        offset + SQLITE_IN_CHUNK_SIZE,
      );
      const placeholders = chunk.map(() => '?').join(', ');
      const toRestore = db
        .prepare(
          `SELECT id FROM articles
           WHERE feed_id = ? AND hidden = 1 AND id IN (${placeholders})`,
        )
        .all(params.id, ...chunk) as Array<{ id: string }>;

      if (toRestore.length === 0) continue;
      const restoreIds = toRestore.map((row) => row.id);
      const restorePlaceholders = restoreIds.map(() => '?').join(', ');
      db.prepare(
        `UPDATE articles
         SET hidden = 0,
             hidden_at = NULL,
             state_version = state_version + 1,
             updated_at = ?
         WHERE feed_id = ? AND hidden = 1 AND id IN (${restorePlaceholders})`,
      ).run(now, params.id, ...restoreIds);
      restoredArticleIds.push(...restoreIds);
    }

    if (removed || restoredArticleIds.length > 0) {
      bumpServerStateRevision(db, now);
    }

    return {
      status: 'ok' as const,
      rule,
      removed,
      restoredArticleIds,
    };
  })();

  if (txResult.status === 'not_found') {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  return Response.json({
    success: true,
    rule: txResult.rule,
    removed: txResult.removed,
    restoredArticleIds: txResult.restoredArticleIds,
    restoredCount: txResult.restoredArticleIds.length,
  });
};
