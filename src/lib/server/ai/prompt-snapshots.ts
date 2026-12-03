import { getDb } from '#lib/server/db/index.ts';
import { buildInteractiveReaderUpgradeExistsSql } from './eligibility';
import { hashArticlePromptInput } from './prompts';

export const AI_PROMPT_SNAPSHOTS_SETTING = 'ai_prompt_snapshots';
const MAX_PROMPT_SNAPSHOTS = 2000;

export type AnalyzedPromptSnapshot = {
  rev: number;
  promptHash: string;
  rankingHash: string;
  metadataId?: string;
  createdAt?: number;
};

export function readAnalyzedPromptSnapshots(
  db = getDb(),
): Record<string, AnalyzedPromptSnapshot> {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_PROMPT_SNAPSHOTS_SETTING) as { value: string } | undefined;
  if (!row?.value) return {};
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, AnalyzedPromptSnapshot> = {};
    for (const [articleId, raw] of Object.entries(parsed)) {
      if (!articleId || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
        continue;
      }
      const entry = raw as Record<string, unknown>;
      if (
        typeof entry.rev === 'number' &&
        Number.isInteger(entry.rev) &&
        typeof entry.promptHash === 'string' &&
        entry.promptHash.length > 0 &&
        typeof entry.rankingHash === 'string'
      ) {
        result[articleId] = {
          rev: entry.rev,
          promptHash: entry.promptHash,
          rankingHash: entry.rankingHash,
          ...(typeof entry.metadataId === 'string' &&
          entry.metadataId.length > 0
            ? { metadataId: entry.metadataId }
            : {}),
          ...(typeof entry.createdAt === 'number' &&
          Number.isFinite(entry.createdAt)
            ? { createdAt: entry.createdAt }
            : {}),
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistPromptSnapshots(
  snapshots: Record<string, AnalyzedPromptSnapshot>,
  now: number,
  db = getDb(),
): void {
  const keys = Object.keys(snapshots);
  if (keys.length === 0) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(
      AI_PROMPT_SNAPSHOTS_SETTING,
    );
    return;
  }
  const bounded: Record<string, AnalyzedPromptSnapshot> = {};
  const startIndex = Math.max(0, keys.length - MAX_PROMPT_SNAPSHOTS);
  for (let index = startIndex; index < keys.length; index += 1) {
    const key = keys[index];
    bounded[key] = snapshots[key];
  }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(AI_PROMPT_SNAPSHOTS_SETTING, JSON.stringify(bounded), now);
}

export function writeAnalyzedPromptSnapshot(
  articleId: string,
  snapshot: AnalyzedPromptSnapshot,
  now = Date.now(),
  db = getDb(),
): void {
  const snapshots = readAnalyzedPromptSnapshots(db);
  delete snapshots[articleId];
  snapshots[articleId] = snapshot;
  persistPromptSnapshots(snapshots, now, db);
}

export function deleteAnalyzedPromptSnapshot(
  articleId: string,
  db = getDb(),
  now = Date.now(),
): void {
  const snapshots = readAnalyzedPromptSnapshots(db);
  if (!(articleId in snapshots)) return;
  delete snapshots[articleId];
  persistPromptSnapshots(snapshots, now, db);
}

export function clearAnalyzedPromptSnapshots(db = getDb()): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(
    AI_PROMPT_SNAPSHOTS_SETTING,
  );
}

export function markTrackedReadyRowsWithChangedPromptsStale(
  db = getDb(),
  now = Date.now(),
): number {
  const snapshots = readAnalyzedPromptSnapshots(db);
  const trackedIds = Object.keys(snapshots);
  if (trackedIds.length === 0) return 0;

  const rows = db
    .prepare(
      `SELECT a.id AS article_id,
              a.title,
              a.author,
              a.categories,
              a.summary,
              a.content,
              COALESCE(a.read, 0) AS read,
              COALESCE(a.saved, 0) AS saved,
              COALESCE(a.hidden, 0) AS hidden,
              CASE WHEN ${buildInteractiveReaderUpgradeExistsSql('a')} THEN 1 ELSE 0 END AS interactive_upgraded,
              am.id AS metadata_id,
              am.created_at AS metadata_created_at,
              am.analysis_status,
              am.processed_at
       FROM articles a
       JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE a.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(trackedIds)) as Array<{
    article_id: string;
    title: string | null;
    author: string | null;
    categories: string | null;
    summary: string | null;
    content: string | null;
    read: number;
    saved: number;
    hidden: number;
    interactive_upgraded: number;
    metadata_id: string;
    metadata_created_at: number;
    analysis_status: string;
    processed_at: number | null;
  }>;

  const seenIds = new Set<string>();
  const staleIds: string[] = [];
  let dirtySnapshots = false;

  for (const row of rows) {
    seenIds.add(row.article_id);
    const snap = snapshots[row.article_id];
    if (!snap) continue;
    if (
      (snap.metadataId !== undefined && snap.metadataId !== row.metadata_id) ||
      (snap.createdAt !== undefined &&
        snap.createdAt !== row.metadata_created_at)
    ) {
      delete snapshots[row.article_id];
      dirtySnapshots = true;
      continue;
    }
    const currentHash = hashArticlePromptInput({
      title: row.title,
      author: row.author,
      categories: row.categories,
      summary: row.summary,
      content: row.content,
    });
    if (currentHash === snap.promptHash) continue;

    delete snapshots[row.article_id];
    dirtySnapshots = true;

    const skipBackgroundArchiveOrHideOnOpen =
      (row.hidden === 1 && row.saved === 0) ||
      (row.read === 1 && row.saved === 0 && row.interactive_upgraded === 0);
    if (
      row.analysis_status === 'ready' &&
      row.processed_at !== null &&
      !skipBackgroundArchiveOrHideOnOpen
    ) {
      staleIds.push(row.article_id);
    }
  }

  for (const trackedId of trackedIds) {
    if (!seenIds.has(trackedId)) {
      delete snapshots[trackedId];
      dirtySnapshots = true;
    }
  }

  if (dirtySnapshots) {
    persistPromptSnapshots(snapshots, now, db);
  }
  if (staleIds.length === 0) return 0;

  return db
    .prepare(
      `UPDATE article_ai_metadata
       SET analysis_error = '',
           processed_at = NULL
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status = 'ready'`,
    )
    .run(JSON.stringify(staleIds)).changes;
}
