import { getDb } from '#lib/server/db/index.ts';

export const AI_CONFIG_REVISION_SETTING = 'ai_config_revision';

export function parseAiConfigRevision(
  value: string | null | undefined,
): number {
  const revision = Number(value || 0);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

export function getAiConfigRevision(db = getDb()): number {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_CONFIG_REVISION_SETTING) as { value: string | null } | undefined;
  return parseAiConfigRevision(row?.value);
}

export function advanceAiConfigRevision(
  now = Date.now(),
  db = getDb(),
): number {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, '1', ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CAST(COALESCE(value, '0') AS INTEGER) + 1,
       updated_at = excluded.updated_at`,
  ).run(AI_CONFIG_REVISION_SETTING, now);
  return getAiConfigRevision(db);
}
