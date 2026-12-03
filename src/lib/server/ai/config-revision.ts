import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';

export const AI_CONFIG_REVISION_KEY = 'ai_config_revision';

export function getAiConfigRevision(db: Database.Database = getDb()): number {
  const row = db
    .prepare(
      'SELECT CAST(value AS INTEGER) AS rev FROM app_settings WHERE key = ?',
    )
    .get(AI_CONFIG_REVISION_KEY) as { rev: number | null } | undefined;
  const rev = Number(row?.rev ?? 0);
  return Number.isFinite(rev) && rev >= 0 ? Math.floor(rev) : 0;
}

/**
 * Advances the monotonic AI configuration revision when active provider/model/
 * endpoint/credentials change or are cleared:
 * - Clears AI provider cooldown so corrected credentials/models run right away
 * - Resets retry budgets and schedules on queued `ai_process` jobs
 * - Resets `'failed'`/`'skipped'` metadata rows that have queued `ai_process` jobs
 *   back to `'pending'`
 * - Never invalidates or clears already-`'ready'` article summaries/metadata
 */
export function advanceAiConfigRevision(
  options: { db?: Database.Database; now?: number } = {},
): number {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  const apply = (): number => {
    const nextRevision = getAiConfigRevision(db) + 1;
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    ).run(AI_CONFIG_REVISION_KEY, String(nextRevision), now);

    db.prepare(
      "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
    ).run();

    db.prepare(
      `UPDATE jobs
       SET attempts = 0,
           scheduled_at = ?,
           error_message = '',
           result = '{}'
       WHERE type = 'ai_process' AND status = 'queued'`,
    ).run(now);

    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_status = 'pending',
           analysis_error = '',
           processed_at = NULL
       WHERE analysis_status IN ('failed', 'skipped')
         AND EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'ai_process'
             AND j.status = 'queued'
             AND CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END = +article_ai_metadata.article_id
         )`,
    ).run();

    return nextRevision;
  };

  return db.inTransaction ? apply() : db.transaction(apply).immediate();
}
