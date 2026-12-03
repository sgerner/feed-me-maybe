import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { AI_ELIGIBLE_VISIBILITY_SQL } from './eligibility';
import {
  normalizeArticlePromptInput,
  type ArticlePromptEquivalenceCandidate,
  type NormalizedArticlePromptInput,
} from './prompts';

export const AI_PROMPT_SNAPSHOTS_KEY = 'ai_prompt_snapshots';
const MAX_TRACKED_PROMPT_SNAPSHOTS = 4000;

export type PersistedPromptSnapshot = {
  metadataId: string;
  createdAt: number;
  revision: number;
  promptHash: string;
  modelScope?: string;
  updatedAt: number;
};

export function getActiveAiModelScope(db: Database.Database = getDb()): string {
  const row = db
    .prepare(
      `SELECT provider_id, model_id, custom_base_url
       FROM provider_configs
       WHERE enabled = 1
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
    )
    .get() as
    | {
        provider_id: string | null;
        model_id: string | null;
        custom_base_url: string | null;
      }
    | undefined;
  if (!row) return '';
  return `${(row.provider_id || '').trim()}\n${(row.model_id || '').trim()}\n${(row.custom_base_url || '').trim()}`;
}

type SnapshotStoreMap = Record<string, PersistedPromptSnapshot>;

let cachedRawJson: string | null = null;
let cachedMap: SnapshotStoreMap | null = null;

export function resetInMemoryPromptSnapshots(): void {
  cachedRawJson = null;
  cachedMap = null;
}

export function computeNormalizedPromptHash(
  input: NormalizedArticlePromptInput,
): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex')
    .slice(0, 32);
}

export function computeArticlePromptHash(
  article: ArticlePromptEquivalenceCandidate,
): string {
  return computeNormalizedPromptHash(normalizeArticlePromptInput(article));
}

function readSnapshotMap(db: Database.Database): SnapshotStoreMap {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_PROMPT_SNAPSHOTS_KEY) as { value: string | null } | undefined;
  const raw = row?.value ?? '';
  if (!raw) {
    cachedRawJson = '';
    cachedMap = {};
    return cachedMap;
  }
  if (cachedMap && cachedRawJson === raw) {
    return cachedMap;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sanitized: SnapshotStoreMap = {};
      for (const [articleId, entry] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        if (!articleId || !entry || typeof entry !== 'object') continue;
        const candidate = entry as Record<string, unknown>;
        if (
          typeof candidate.metadataId === 'string' &&
          typeof candidate.createdAt === 'number' &&
          typeof candidate.revision === 'number' &&
          typeof candidate.promptHash === 'string'
        ) {
          sanitized[articleId] = {
            metadataId: candidate.metadataId,
            createdAt: candidate.createdAt,
            revision: candidate.revision,
            promptHash: candidate.promptHash,
            ...(typeof candidate.modelScope === 'string' &&
            candidate.modelScope.length > 0
              ? { modelScope: candidate.modelScope }
              : {}),
            updatedAt:
              typeof candidate.updatedAt === 'number'
                ? candidate.updatedAt
                : candidate.createdAt,
          };
        }
      }
      cachedRawJson = raw;
      cachedMap = sanitized;
      return sanitized;
    }
  } catch {
    // Recover cleanly from corrupt JSON if ever present.
  }
  cachedRawJson = '';
  cachedMap = {};
  return cachedMap;
}

function writeSnapshotMap(
  db: Database.Database,
  map: SnapshotStoreMap,
  now: number,
): void {
  const entries = Object.entries(map);
  let trimmedMap = map;
  if (entries.length > MAX_TRACKED_PROMPT_SNAPSHOTS) {
    entries.sort(([, a], [, b]) => b.updatedAt - a.updatedAt);
    trimmedMap = Object.fromEntries(
      entries.slice(0, MAX_TRACKED_PROMPT_SNAPSHOTS),
    );
  }
  const serialized = JSON.stringify(trimmedMap);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(AI_PROMPT_SNAPSHOTS_KEY, serialized, now);
  cachedRawJson = serialized;
  cachedMap = trimmedMap;
}

export function recordPromptSnapshot(
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
    revision: number;
    promptInput: NormalizedArticlePromptInput;
    modelScope?: string;
    now?: number;
    db?: Database.Database;
  },
): void {
  if (!articleId || !options.metadataId) return;
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const modelScope = options.modelScope ?? getActiveAiModelScope(db);
  const current = { ...readSnapshotMap(db) };
  current[articleId] = {
    metadataId: options.metadataId,
    createdAt: options.createdAt,
    revision: options.revision,
    promptHash: computeNormalizedPromptHash(options.promptInput),
    ...(modelScope ? { modelScope } : {}),
    updatedAt: now,
  };
  writeSnapshotMap(db, current, now);
}

/**
 * When an article with `'ready'` AI metadata has its prompt-bearing fields
 * upgraded while AI processing is disabled, record the pre-upgrade prompt
 * snapshot (if no snapshot existed yet for that metadata row) without mutating
 * `article_ai_metadata` while AI is off. If AI is later re-enabled, backfill
 * detects that the current article text diverges from the snapshot and refreshes
 * the summary, while `findReusableAnalysis` avoids copying pre-upgrade summaries.
 */
export function recordDisabledAiPromptDivergence(
  articleId: string,
  preUpgradeArticle: ArticlePromptEquivalenceCandidate,
  options: {
    revision: number;
    now?: number;
    db?: Database.Database;
  },
): void {
  if (!articleId) return;
  const db = options.db ?? getDb();
  const metaRow = db
    .prepare(
      `SELECT id, created_at, analysis_status
       FROM article_ai_metadata
       WHERE article_id = ?`,
    )
    .get(articleId) as
    { id: string; created_at: number; analysis_status: string } | undefined;
  if (!metaRow || metaRow.analysis_status !== 'ready') return;

  const existing = readPersistedPromptSnapshotForRow(articleId, {
    metadataId: metaRow.id,
    createdAt: Number(metaRow.created_at),
    db,
  });
  if (existing) {
    // Existing snapshot already captures the prompt that produced this ready row.
    return;
  }

  recordPromptSnapshot(articleId, {
    metadataId: metaRow.id,
    createdAt: Number(metaRow.created_at),
    revision: options.revision,
    promptInput: normalizeArticlePromptInput(preUpgradeArticle),
    now: options.now ?? Date.now(),
    db,
  });
}

export function readPersistedPromptSnapshotForRow(
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
    db?: Database.Database;
  },
): PersistedPromptSnapshot | null {
  if (!articleId || !options.metadataId) return null;
  const db = options.db ?? getDb();
  const map = readSnapshotMap(db);
  const entry = map[articleId];
  if (!entry) return null;
  if (
    entry.metadataId !== options.metadataId ||
    entry.createdAt !== Number(options.createdAt)
  ) {
    return null;
  }
  return entry;
}

export function readVerifiedPromptSnapshot(
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
    expectedRevision: number;
    expectedModelScope?: string;
    promptInput: NormalizedArticlePromptInput;
    db?: Database.Database;
  },
): PersistedPromptSnapshot | null {
  const db = options.db ?? getDb();
  const entry = readPersistedPromptSnapshotForRow(articleId, {
    metadataId: options.metadataId,
    createdAt: options.createdAt,
    db,
  });
  if (!entry) return null;
  if (entry.revision !== options.expectedRevision) return null;
  const currentScope = options.expectedModelScope ?? getActiveAiModelScope(db);
  if ((entry.modelScope || '') !== currentScope) return null;
  if (entry.promptHash !== computeNormalizedPromptHash(options.promptInput)) {
    return null;
  }
  return entry;
}

export function clearPersistedPromptSnapshots(
  db: Database.Database = getDb(),
): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(
    AI_PROMPT_SNAPSHOTS_KEY,
  );
  resetInMemoryPromptSnapshots();
}

/**
 * Finds visible (non-hidden) `'ready'` AI metadata rows whose current article
 * text has diverged from the prompt snapshot that produced the `'ready'`
 * summary (e.g. upgraded while AI was disabled), marking `processed_at = NULL`
 * so `enqueueAiBackfill` queues a fresh `ai_process` run while keeping the
 * existing `'ready'` summary visible in the UI until the new analysis commits.
 * Hidden `hide_on_open` `'ready'` rows are never invalidated.
 */
export function markTrackedReadyRowsWithChangedPromptsStale(
  db: Database.Database = getDb(),
  _now = Date.now(),
): string[] {
  const map = readSnapshotMap(db);
  const trackedIds = Object.keys(map);
  if (trackedIds.length === 0) return [];

  const staleIds: string[] = [];
  for (let offset = 0; offset < trackedIds.length; offset += 400) {
    const chunk = trackedIds.slice(offset, offset + 400);
    const rows = db
      .prepare(
        `SELECT a.id, a.title, a.author, a.categories, a.summary, a.content,
                am.id AS metadata_id, am.created_at, am.processed_at
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         JOIN article_ai_metadata am ON am.article_id = a.id
         WHERE a.id IN (${chunk.map(() => '?').join(', ')})
           AND am.analysis_status = 'ready'
           AND COALESCE(a.hidden, 0) = 0
           AND ${AI_ELIGIBLE_VISIBILITY_SQL}`,
      )
      .all(...chunk) as Array<{
      id: string;
      title: string | null;
      author: string | null;
      categories: string | null;
      summary: string | null;
      content: string | null;
      metadata_id: string;
      created_at: number;
      processed_at: number | null;
    }>;

    for (const row of rows) {
      const snapshot = map[row.id];
      if (
        !snapshot ||
        snapshot.metadataId !== row.metadata_id ||
        snapshot.createdAt !== Number(row.created_at)
      ) {
        continue;
      }
      const currentHash = computeArticlePromptHash({
        title: row.title,
        author: row.author,
        categories: row.categories,
        summary: row.summary,
        content: row.content,
      });
      if (currentHash !== snapshot.promptHash) {
        staleIds.push(row.id);
      }
    }
  }

  if (staleIds.length > 0) {
    for (let offset = 0; offset < staleIds.length; offset += 400) {
      const chunk = staleIds.slice(offset, offset + 400);
      db.prepare(
        `UPDATE article_ai_metadata
         SET processed_at = NULL
         WHERE analysis_status = 'ready'
           AND processed_at IS NOT NULL
           AND article_id IN (${chunk.map(() => '?').join(', ')})`,
      ).run(...chunk);
    }
  }

  return staleIds;
}
