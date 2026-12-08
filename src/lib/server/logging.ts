import crypto from 'node:crypto';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
  redactSecrets,
} from './ai/redact.ts';
import { getDb } from './db/index.ts';

type AppErrorDetails = Record<string, unknown>;

const MAX_ERROR_STACK_LENGTH = 4000;
const MAX_SERIALIZED_DETAILS_LENGTH = 16_384;

const SENSITIVE_DETAIL_KEY_PATTERN =
  /(?:^|[_-])(?:pass(?:word|wd)?|secret|token|key|cookie|credentials?|signature|sig|authorization|auth)(?:$|[_-])|(?:password|passwd|secret|apikey|api_key|accesstoken|access_token|refreshtoken|refresh_token|authtoken|auth_token|apitoken|api_token|clientsecret|client_secret|cookieheader|cookie_header|authheader|auth_header|authpassword|auth_password|privatekey|private_key|secretkey|secret_key|credentials?|signature)/i;

function sanitizeDetailValue(
  value: unknown,
  seen: WeakSet<object>,
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactBoundedSecrets(value, MAX_DIAGNOSTIC_ERROR_LENGTH);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 6) return '[Truncated]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => sanitizeDetailValue(item, seen, depth + 1));
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryVal] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (SENSITIVE_DETAIL_KEY_PATTERN.test(entryKey)) {
        out[entryKey] =
          entryVal === null || entryVal === undefined || entryVal === ''
            ? entryVal
            : '[REDACTED]';
      } else {
        out[entryKey] = sanitizeDetailValue(entryVal, seen, depth + 1);
      }
    }
    return out;
  }
  return redactBoundedSecrets(String(value), MAX_DIAGNOSTIC_ERROR_LENGTH);
}

export function sanitizeErrorDetails(
  details: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return {};
  }
  return sanitizeDetailValue(details, new WeakSet()) as Record<string, unknown>;
}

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
      message: JSON.stringify(error) ?? 'Unknown error',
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
  const redactedMessage = redactBoundedSecrets(
    serialized.message,
    MAX_DIAGNOSTIC_ERROR_LENGTH,
  );
  const redactedStack = serialized.stack
    ? redactBoundedSecrets(serialized.stack, MAX_ERROR_STACK_LENGTH)
    : '';
  const redactedPath = input.path
    ? redactBoundedSecrets(input.path, MAX_DIAGNOSTIC_ERROR_LENGTH)
    : '';
  const details = sanitizeErrorDetails({
    ...(input.details || {}),
    errorName: serialized.name,
  });
  let serializedDetails: string;
  try {
    const rawDetailsJson = JSON.stringify(details);
    if (rawDetailsJson.length <= MAX_SERIALIZED_DETAILS_LENGTH) {
      serializedDetails = redactSecrets(rawDetailsJson);
    } else {
      const compactDetails: Record<string, unknown> = {
        errorName: redactBoundedSecrets(
          serialized.name,
          MAX_DIAGNOSTIC_ERROR_LENGTH,
        ),
        truncated: true,
      };
      for (const idKey of ['feedId', 'articleId', 'webhookId'] as const) {
        if (typeof details[idKey] === 'string') {
          compactDetails[idKey] = redactBoundedSecrets(
            details[idKey],
            MAX_DIAGNOSTIC_ERROR_LENGTH,
          );
        }
      }
      if (Array.isArray(details.articleIds)) {
        compactDetails.articleIds = details.articleIds
          .slice(0, 10)
          .filter((item): item is string => typeof item === 'string')
          .map((item) =>
            redactBoundedSecrets(item, MAX_DIAGNOSTIC_ERROR_LENGTH),
          );
      }
      serializedDetails = redactSecrets(JSON.stringify(compactDetails));
    }
  } catch {
    serializedDetails = JSON.stringify({
      errorName: redactBoundedSecrets(
        serialized.name,
        MAX_DIAGNOSTIC_ERROR_LENGTH,
      ),
    });
  }

  try {
    const db = getDb();
    db.prepare(
      'INSERT INTO app_error_logs (id, source, message, details, path, method, stack, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      crypto.randomUUID(),
      input.source,
      redactedMessage,
      serializedDetails,
      redactedPath,
      input.method || '',
      redactedStack,
      Date.now(),
    );
  } catch (logError) {
    console.error('[logging] Failed to persist application error', logError, {
      source: input.source,
      message: redactedMessage,
      details: serializedDetails,
    });
  }
}

const SCORE_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Trim operational history without touching reader history or active crawl, AI, or ranking tombstones. */
export function pruneOperationalHistory(now: number): void {
  const db = getDb();
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  const scoreHistoryCutoff = now - SCORE_HISTORY_RETENTION_MS;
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
      `DELETE FROM webhook_deliveries
       WHERE status IN ('delivered', 'failed')
         AND COALESCE(completed_at, updated_at, created_at) < ?
         AND id NOT IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY webhook_id ORDER BY updated_at DESC, created_at DESC, rowid DESC) AS newest
             FROM webhook_deliveries
             WHERE status IN ('delivered', 'failed')
           ) WHERE newest = 1
           UNION
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY webhook_id ORDER BY COALESCE(completed_at, updated_at, created_at) DESC, updated_at DESC, created_at DESC, rowid DESC) AS newest
             FROM webhook_deliveries
             WHERE status = 'delivered'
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
             AND json_valid(j.payload) = 1
             AND json_extract(j.payload, '$.articleId') = articles.id
             AND json_valid(j.result) = 1
             AND json_extract(j.result, '$.upgraded') = 1
         ) THEN 'crawled'
         WHEN COALESCE(TRIM(strip_html(COALESCE(content, ''))), '') = ''
          AND COALESCE(TRIM(strip_html(COALESCE(summary, ''))), '') = ''
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
         THEN 'empty'
         WHEN body_origin IN ('feed', 'feed_full') THEN 'full'
         WHEN body_origin IN ('feed_summary', 'feed_excerpt') THEN 'summary'
         WHEN EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'article_crawl'
             AND j.status = 'completed'
             AND json_valid(j.payload) = 1
             AND json_extract(j.payload, '$.articleId') = articles.id
             AND json_valid(j.result) = 1
             AND json_extract(j.result, '$.upgraded') = 0
         )
          AND length(TRIM(strip_html(COALESCE(content, '')))) <= 1200
          AND (
            length(TRIM(strip_html(COALESCE(content, '')))) <
              length(TRIM(strip_html(COALESCE(summary, '')))) + 50
            OR (
              LOWER(COALESCE(content, '')) NOT LIKE '%<p%</p>%<p%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h1%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h2%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h3%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h4%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h5%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h6%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<ul%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<ol%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<pre%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<blockquote%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<table%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<figure%'
            )
          )
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
         THEN 'summary'
         WHEN (
           length(TRIM(strip_html(COALESCE(content, '')))) <=
             length(TRIM(strip_html(COALESCE(summary, ''))))
           OR (
             length(TRIM(strip_html(COALESCE(summary, '')))) >= 480
             AND length(rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…')) >= 470
             AND length(TRIM(strip_html(COALESCE(content, '')))) <= 1200
             AND substr(
               TRIM(strip_html(COALESCE(content, ''))),
               1,
               length(rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…'))
             ) = rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…')
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<p%</p>%<p%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<h1%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<h2%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<h3%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<h4%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<h5%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<h6%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<ul%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<ol%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<pre%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<blockquote%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<table%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<figure%'
           )
         )
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
          AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
         THEN 'summary'
         ELSE 'full'
       END
       WHERE COALESCE(body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled')`,
    ).run();
    db.prepare('DELETE FROM article_score_history WHERE created_at < ?').run(
      scoreHistoryCutoff,
    );
    db.prepare(
      `DELETE FROM jobs
       WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver', 'jev_process')
         AND status IN ('completed', 'failed')
         AND completed_at < ?
         AND (
           type IN ('feed_fetch', 'webhook_deliver')
           OR (
             type = 'ai_process'
             AND id != COALESCE((
               SELECT keep_ai.id
               FROM jobs keep_ai
               JOIN articles a
                 ON a.id = CASE
                   WHEN json_valid(keep_ai.payload) = 1
                   THEN json_extract(keep_ai.payload, '$.articleId')
                 END
               WHERE keep_ai.type = 'ai_process'
                 AND keep_ai.status IN ('completed', 'failed')
                 AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
                 AND a.cleared_at IS NULL
                 AND (
                   (
                     keep_ai.status = 'failed'
                     AND (
                       COALESCE(
                         CASE
                           WHEN json_valid(keep_ai.payload) = 1
                           THEN json_extract(keep_ai.payload, '$.aiBackfillRecovery')
                         END,
                         0
                       ) = 1
                       OR COALESCE(
                         CASE
                           WHEN json_valid(keep_ai.result) = 1
                           THEN json_extract(keep_ai.result, '$.truncation')
                         END,
                         0
                       ) = 1
                       OR COALESCE(
                         CASE
                           WHEN json_valid(keep_ai.result) = 1
                           THEN json_extract(keep_ai.result, '$.permanentTruncation')
                         END,
                         0
                       ) = 1
                       OR lower(COALESCE(keep_ai.error_message, '')) LIKE '%truncat%'
                       OR lower(COALESCE(keep_ai.error_message, '')) LIKE '%output limit%'
                       OR lower(COALESCE(keep_ai.error_message, '')) LIKE '%token limit%'
                       OR EXISTS (
                         SELECT 1 FROM article_ai_metadata am_failed
                         WHERE am_failed.article_id = a.id
                           AND (
                             am_failed.analysis_status = 'failed'
                             OR (
                               am_failed.analysis_status = 'ready'
                               AND am_failed.processed_at IS NULL
                               AND COALESCE(am_failed.analysis_error, '') != ''
                             )
                           )
                       )
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM jobs newer_ai
                       WHERE newer_ai.type = 'ai_process'
                         AND newer_ai.status = 'completed'
                         AND CASE
                           WHEN json_valid(newer_ai.payload) = 1
                           THEN json_extract(newer_ai.payload, '$.articleId')
                         END = a.id
                         AND COALESCE(
                           CASE
                             WHEN json_valid(newer_ai.result) = 1
                             THEN json_extract(newer_ai.result, '$.skipped')
                           END,
                           0
                         ) != 1
                         AND (
                           COALESCE(newer_ai.completed_at, newer_ai.created_at) >
                             COALESCE(keep_ai.completed_at, keep_ai.created_at)
                           OR (
                             COALESCE(newer_ai.completed_at, newer_ai.created_at) =
                               COALESCE(keep_ai.completed_at, keep_ai.created_at)
                             AND newer_ai.rowid > keep_ai.rowid
                           )
                         )
                     )
                   )
                   OR (
                     NOT EXISTS (
                       SELECT 1 FROM article_ai_metadata am
                       WHERE am.article_id = a.id
                     )
                     AND (
                       keep_ai.status = 'failed'
                       OR (
                         keep_ai.status = 'completed'
                         AND COALESCE(
                           CASE
                             WHEN json_valid(keep_ai.result) = 1
                             THEN json_extract(keep_ai.result, '$.skipped')
                           END,
                           0
                         ) != 1
                       )
                     )
                   )
                 )
                 AND CASE
                   WHEN json_valid(keep_ai.payload) = 1
                   THEN json_extract(keep_ai.payload, '$.articleId')
                 END = CASE
                   WHEN json_valid(jobs.payload) = 1
                   THEN json_extract(jobs.payload, '$.articleId')
                 END
               ORDER BY COALESCE(keep_ai.completed_at, keep_ai.created_at) DESC, keep_ai.created_at DESC, keep_ai.rowid DESC
               LIMIT 1
             ), '')
           )
           OR (
             type = 'article_crawl'
             AND id != COALESCE((
               SELECT keep.id
               FROM jobs keep
               JOIN articles a
                 ON a.id = CASE
                   WHEN json_valid(keep.payload) = 1
                   THEN json_extract(keep.payload, '$.articleId')
                 END
               WHERE keep.type = 'article_crawl'
                 AND (
                   keep.status = 'failed'
                   OR (
                     keep.status = 'completed'
                     AND COALESCE(
                       CASE
                         WHEN json_valid(keep.result) = 1
                         THEN json_extract(keep.result, '$.status')
                       END,
                       ''
                     ) != 'skipped'
                   )
                 )
                 AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
                 AND a.cleared_at IS NULL
                 AND (
                   a.body_origin IN ('empty', 'summary')
                   OR (
                     a.body_origin = 'crawled'
                     AND EXISTS (
                       SELECT 1 FROM feeds f
                       WHERE f.id = a.feed_id
                         AND (
                           COALESCE(f.fetch_full_text, 0) = 1
                           OR TRIM(COALESCE(f.css_selector, '')) != ''
                           OR TRIM(COALESCE(f.remove_selector, '')) != ''
                         )
                     )
                   )
                   OR (
                     a.body_origin = 'full'
                     AND EXISTS (
                       SELECT 1 FROM feeds f
                       WHERE f.id = a.feed_id
                         AND (
                           TRIM(COALESCE(f.css_selector, '')) != ''
                           OR TRIM(COALESCE(f.remove_selector, '')) != ''
                         )
                     )
                   )
                   OR (
                     COALESCE(a.body_origin, '') = ''
                     AND length(strip_html(COALESCE(a.content, ''))) <=
                         length(strip_html(COALESCE(a.summary, '')))
                   )
                   OR COALESCE(
                     CASE
                       WHEN json_valid(keep.result) = 1
                       THEN json_extract(keep.result, '$.truncation')
                     END,
                     0
                   ) = 1
                   OR COALESCE(
                     CASE
                       WHEN json_valid(keep.result) = 1
                       THEN json_extract(keep.result, '$.permanentTruncation')
                     END,
                     0
                   ) = 1
                 )
                 AND CASE
                   WHEN json_valid(keep.payload) = 1
                   THEN json_extract(keep.payload, '$.articleId')
                 END = CASE
                   WHEN json_valid(jobs.payload) = 1
                   THEN json_extract(jobs.payload, '$.articleId')
                 END
               ORDER BY COALESCE(keep.completed_at, keep.created_at) DESC, keep.created_at DESC, keep.rowid DESC
               LIMIT 1
             ), '')
             AND id != COALESCE((
               SELECT keep_arch.id
               FROM jobs keep_arch
               JOIN articles a
                 ON a.id = CASE
                   WHEN json_valid(keep_arch.payload) = 1
                   THEN json_extract(keep_arch.payload, '$.articleId')
                 END
               WHERE keep_arch.type = 'article_crawl'
                 AND keep_arch.status = 'completed'
                 AND json_valid(keep_arch.result) = 1
                 AND json_extract(keep_arch.result, '$.source') = 'archive'
                 AND CASE
                   WHEN json_valid(keep_arch.payload) = 1
                   THEN json_extract(keep_arch.payload, '$.articleId')
                 END = CASE
                   WHEN json_valid(jobs.payload) = 1
                   THEN json_extract(jobs.payload, '$.articleId')
                 END
               ORDER BY keep_arch.completed_at DESC, keep_arch.created_at DESC, keep_arch.id DESC
               LIMIT 1
             ), '')
           )
           OR (
             type = 'jev_process'
             AND NOT (
               (
                 (
                   status = 'completed'
                   AND json_valid(payload) = 1
                   AND COALESCE(json_extract(payload, '$.backfill'), 0) = 1
                   AND CASE WHEN json_valid(result) = 1
                            THEN COALESCE(json_extract(result, '$.skipped'), 0)
                            ELSE 0 END != 1
                   AND CASE WHEN json_valid(result) = 1
                            THEN COALESCE(json_extract(result, '$.processed'), 1)
                            ELSE 1 END != 0
                 )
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
