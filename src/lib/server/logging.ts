import crypto from 'node:crypto';
import { getDb } from './db';

type AppErrorDetails = Record<string, unknown>;

function serializeError(error: unknown): {
  message: string;
  stack: string;
  name: string;
} {
  if (error instanceof Error) {
    return {
      message: error.message || 'Unknown error',
      stack: error.stack || '',
      name: error.name || 'Error',
    };
  }

  if (typeof error === 'string') {
    return {
      message: error,
      stack: '',
      name: 'Error',
    };
  }

  try {
    return {
      message: JSON.stringify(error),
      stack: '',
      name: 'Error',
    };
  } catch {
    return {
      message: 'Unknown error',
      stack: '',
      name: 'Error',
    };
  }
}

export function recordAppError(input: {
  source: string;
  error: unknown;
  details?: AppErrorDetails;
  path?: string;
  method?: string;
}): void {
  const serialized = serializeError(input.error);
  const details = {
    ...(input.details || {}),
    errorName: serialized.name,
  };

  try {
    const db = getDb();
    db.prepare(
      'INSERT INTO app_error_logs (id, source, message, details, path, method, stack, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      crypto.randomUUID(),
      input.source,
      serialized.message,
      JSON.stringify(details),
      input.path || '',
      input.method || '',
      serialized.stack || '',
      Date.now(),
    );
  } catch (logError) {
    console.error('[logging] Failed to persist application error', logError, {
      source: input.source,
      message: serialized.message,
      details,
    });
  }
}

/** Trim operational history without touching reader history or active ranking tombstones. */
export function pruneOperationalHistory(now: number): void {
  const db = getDb();
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  db.transaction(() => {
    db.prepare('DELETE FROM app_error_logs WHERE created_at < ?').run(cutoff);
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    db.prepare(
      `DELETE FROM feed_fetch_logs
       WHERE status NOT IN ('pending', 'fetching') AND created_at < ?
         AND id NOT IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY feed_id ORDER BY created_at DESC, rowid DESC) AS newest
             FROM feed_fetch_logs
           ) WHERE newest = 1
           UNION
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY feed_id ORDER BY completed_at DESC, rowid DESC) AS newest
             FROM feed_fetch_logs WHERE status = 'success'
           ) WHERE newest = 1
         )`,
    ).run(cutoff);
    db.prepare(
      `UPDATE articles
       SET body_origin = CASE
         WHEN body_origin = 'extracted' THEN 'crawled'
         WHEN EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'article_crawl'
             AND j.status = 'completed'
             AND CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END = articles.id
             AND CASE WHEN json_valid(j.result) = 1
                      THEN COALESCE(json_extract(j.result, '$.upgraded'), 0)
                      ELSE 0 END = 1
         ) THEN 'crawled'
         WHEN length(trim(strip_html(COALESCE(content, '')))) = 0
              AND length(trim(strip_html(COALESCE(summary, '')))) = 0
              AND length(trim(COALESCE(content, ''))) = 0
              AND length(trim(COALESCE(summary, ''))) = 0
           THEN 'empty'
         WHEN body_origin IN ('feed', 'feed_full') THEN 'full'
         WHEN body_origin IN ('feed_summary', 'feed_excerpt') THEN 'summary'
         WHEN length(strip_html(COALESCE(content, ''))) > length(strip_html(COALESCE(summary, '')))
              OR (
                length(strip_html(COALESCE(content, ''))) = 0
                AND length(strip_html(COALESCE(summary, ''))) = 0
                AND length(trim(COALESCE(content, ''))) > 0
              )
           THEN 'full'
         ELSE 'summary'
       END
       WHERE COALESCE(body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled')`,
    ).run();
    db.prepare(
      `DELETE FROM jobs
       WHERE status IN ('completed', 'failed')
         AND completed_at < ?
         AND (
           type IN ('feed_fetch', 'ai_process')
           OR (
             type = 'article_crawl'
             AND (
               status != 'completed'
               OR id != COALESCE((
                 SELECT keep.id
                 FROM jobs keep
                 JOIN articles a
                   ON a.id = CASE
                     WHEN json_valid(keep.payload) = 1
                     THEN json_extract(keep.payload, '$.articleId')
                   END
                 WHERE keep.type = 'article_crawl'
                   AND keep.status = 'completed'
                   AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
                   AND a.cleared_at IS NULL
                   AND (
                     a.body_origin IN ('empty', 'summary')
                     OR (
                       a.body_origin = 'full'
                       AND EXISTS (
                         SELECT 1 FROM feeds f
                         WHERE f.id = a.feed_id
                           AND TRIM(COALESCE(f.css_selector, '')) != ''
                       )
                     )
                   )
                   AND CASE
                     WHEN json_valid(keep.payload) = 1
                     THEN json_extract(keep.payload, '$.articleId')
                   END = CASE
                     WHEN json_valid(jobs.payload) = 1
                     THEN json_extract(jobs.payload, '$.articleId')
                   END
                 ORDER BY keep.completed_at DESC, keep.created_at DESC, keep.id DESC
                 LIMIT 1
               ), '')
             )
           )
           OR (
             type = 'jev_process'
             AND NOT (
               (
                 (status = 'completed' AND json_valid(payload) = 1 AND COALESCE(json_extract(payload, '$.backfill'), 0) = 1)
                 OR (status = 'failed' AND json_valid(payload) = 1 AND COALESCE(json_extract(payload, '$.backfillRecovery'), 0) = 1)
               )
               AND EXISTS (
                 SELECT 1 FROM articles a
                 WHERE a.id = CASE
                   WHEN json_valid(jobs.payload) = 1
                   THEN json_extract(jobs.payload, '$.articleId')
                 END
                   AND a.jev_score IS NULL
               )
             )
           )
         )`,
    ).run(cutoff);
  }).immediate();
}
