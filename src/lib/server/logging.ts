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
             SELECT id, ROW_NUMBER() OVER (PARTITION BY feed_id ORDER BY created_at DESC, id DESC) AS newest
             FROM feed_fetch_logs
           ) WHERE newest = 1
           UNION
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY feed_id ORDER BY completed_at DESC, id DESC) AS newest
             FROM feed_fetch_logs WHERE status = 'success'
           ) WHERE newest = 1
         )`,
    ).run(cutoff);
    db.prepare(
      `UPDATE articles
       SET body_origin = CASE
         WHEN EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'article_crawl'
             AND j.status = 'completed'
             AND json_valid(j.payload) = 1
             AND json_extract(j.payload, '$.articleId') = articles.id
             AND json_valid(j.result) = 1
             AND COALESCE(json_extract(j.result, '$.upgraded'), 0) = 1
         )
           THEN 'crawled'
         WHEN length(strip_html(COALESCE(content, ''))) = 0
              AND length(strip_html(COALESCE(summary, ''))) = 0
              AND TRIM(COALESCE(content, '')) = ''
              AND TRIM(COALESCE(summary, '')) = ''
           THEN 'empty'
         WHEN length(strip_html(COALESCE(content, ''))) = 0
              AND length(strip_html(COALESCE(summary, ''))) = 0
              AND TRIM(COALESCE(content, '')) != ''
              AND TRIM(COALESCE(summary, '')) = ''
           THEN 'full'
         WHEN length(strip_html(COALESCE(content, ''))) <= length(strip_html(COALESCE(summary, '')))
           THEN 'summary'
         ELSE 'full'
       END
       WHERE body_origin NOT IN ('empty', 'summary', 'full', 'crawled')
          OR (
            body_origin != 'crawled'
            AND EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.type = 'article_crawl'
                AND j.status = 'completed'
                AND json_valid(j.payload) = 1
                AND json_extract(j.payload, '$.articleId') = articles.id
                AND json_valid(j.result) = 1
                AND COALESCE(json_extract(j.result, '$.upgraded'), 0) = 1
            )
          )`,
    ).run();
    db.prepare(
      `DELETE FROM jobs
       WHERE status IN ('completed', 'failed')
         AND completed_at < ?
         AND (
           type IN ('feed_fetch', 'ai_process')
           OR (
             type = 'article_crawl'
             AND id NOT IN (
               SELECT id FROM (
                 SELECT j.id,
                        ROW_NUMBER() OVER (
                          PARTITION BY json_extract(j.payload, '$.articleId')
                          ORDER BY COALESCE(j.completed_at, j.created_at) DESC,
                                   j.created_at DESC,
                                   j.id DESC
                        ) AS newest
                 FROM jobs j
                 JOIN articles a
                   ON a.id = CASE
                     WHEN json_valid(j.payload) = 1
                     THEN json_extract(j.payload, '$.articleId')
                   END
                 WHERE j.type = 'article_crawl'
                   AND j.status = 'completed'
                   AND a.cleared_at IS NULL
                   AND COALESCE(a.read, 0) = 0
                   AND a.body_origin IN ('empty', 'summary')
               )
               WHERE newest = 1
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
