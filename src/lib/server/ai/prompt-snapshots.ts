import { getDb } from '#lib/server/db/index.ts';

export const AI_PROMPT_SNAPSHOTS_SETTING = 'ai_prompt_snapshots';
const MAX_PROMPT_SNAPSHOTS = 2000;

export type AnalyzedPromptSnapshot = {
  rev: number;
  promptHash: string;
  rankingHash: string;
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
