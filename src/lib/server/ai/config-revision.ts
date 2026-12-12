import { getDb } from '#lib/server/db/index.ts';
import { resetAiCapabilityFallbackCache } from './client.ts';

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

/**
 * Advance the monotonic AI configuration revision, clear any active AI
 * provider cooldown, and reset retry delays and attempt counts on queued
 * enrichment jobs so newly saved configurations take effect immediately.
 */
export function advanceAiConfigRevision(
  now = Date.now(),
  db = getDb(),
): number {
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, '1', ?)
       ON CONFLICT(key) DO UPDATE SET
         value = CAST(COALESCE(value, '0') AS INTEGER) + 1,
         updated_at = excluded.updated_at`,
    ).run(AI_CONFIG_REVISION_SETTING, now);

    db.prepare(
      "DELETE FROM app_settings WHERE key IN ('provider_cooldown_ai_process', 'provider_cooldown_ai_digest')",
    ).run();

    db.prepare(
      `UPDATE jobs
       SET attempts = 0,
           scheduled_at = ?,
           error_message = '',
           result = '{}'
       WHERE type = 'ai_process'
         AND status = 'queued'
         AND (
           attempts > 0
           OR scheduled_at IS NULL
           OR scheduled_at > ?
           OR COALESCE(error_message, '') != ''
           OR COALESCE(result, '{}') != '{}'
         )`,
    ).run(now, now);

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
             AND CASE
               WHEN json_valid(j.payload) = 1
               THEN json_extract(j.payload, '$.articleId')
             END = +article_ai_metadata.article_id
         )`,
    ).run();

    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_error = ''
       WHERE analysis_status = 'ready'
         AND COALESCE(analysis_error, '') != ''
         AND EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'ai_process'
             AND j.status = 'queued'
             AND CASE
               WHEN json_valid(j.payload) = 1
               THEN json_extract(j.payload, '$.articleId')
             END = +article_ai_metadata.article_id
         )`,
    ).run();

    return getAiConfigRevision(db);
  });

  const nextRevision = tx();
  resetAiCapabilityFallbackCache();
  return nextRevision;
}
