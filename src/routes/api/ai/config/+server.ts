import {
  buildPureHideOnOpenWhereClause,
  getPureHideOnOpenArticleIds,
} from '#lib/server/history.ts';
import type { RequestHandler } from './$types';
import { encrypt } from '#lib/server/ai/crypto.ts';
import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import { isLoopbackUrl } from '#lib/server/network.ts';
import {
  isCustomAiProviderId,
  isValidCustomModelId,
  resolveValidatedAiConfigRequest,
} from '#lib/server/ai/config-validation.ts';
import { getProvider } from '#lib/server/ai/models-dev.ts';
import {
  AI_PROCESS_JOB_TYPE,
  type AiRetryBatchCandidate,
  enqueueAiBackfill,
  enqueueAiRetryBatch,
  getProviderCooldown,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  AI_SECRET_KEY_FINGERPRINT_SETTING,
  decryptProviderCredentials,
  getAiSecretKeyFingerprint,
  hasUsableProviderAuth,
  inspectProviderCredentials,
  isProviderCredentialsUnreadable,
  mergeProviderCredentials,
  UNREADABLE_AI_CREDENTIALS_ERROR,
} from '#lib/server/ai/credentials.ts';
import {
  advanceAiConfigRevision,
  getAiConfigRevision,
} from '#lib/server/ai/config-revision.ts';
import {
  AI_PROVIDER_CATALOG_SNAPSHOT_SETTING,
  clearPersistedCatalogProviderSnapshot,
  readPersistedCatalogProviderSnapshot,
  savePersistedCatalogProviderSnapshot,
} from '#lib/server/ai/runtime.ts';
import {
  canAnalyzeExistingArticle,
  hasInteractiveCrawlUpgrade,
  settlePendingAiMetadataAsSkipped,
  settlePendingAiMetadataIfIneligibleForArticles,
} from '#lib/server/ai/eligibility.ts';
import {
  RECENT_AI_STALE_UPGRADE_WINDOW_MS,
  sqlAiFailedJobMatchesCurrentRefresh,
  sqlAiIdentityUnavailableFailureActive,
  sqlArticleCrawlUnsettled,
  sqlArticleEligibleForBackgroundAi,
  sqlArticleHasReadableText,
  sqlArticleReadyRefreshTerminallyFailed,
  sqlHasPermanentTruncationFailure,
} from '#lib/server/feed/enrichment-sql.ts';
import {
  clearPersistedPromptSnapshots,
  hasMatchingPersistedPromptSnapshot,
  markTrackedReadyRowsWithChangedPromptsStale,
} from '#lib/server/ai/prompt-snapshots.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import {
  getPreferredReadingLanguage,
  setPreferredReadingLanguage,
} from '#lib/server/ai/translation.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

function sanitizeAnalysisError(raw: string | null | undefined): string {
  return redactSecrets(String(raw ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function resetEligibleFailedAndSkippedAiMetadata(
  db: ReturnType<typeof getDb>,
  now: number,
  options: { preservePermanentTruncation: boolean },
): void {
  const recentStaleCutoffSql = String(
    Math.floor(now - RECENT_AI_STALE_UPGRADE_WINDOW_MS),
  );
  const cheapArticleEligibleClause = `a.cleared_at IS NULL
    AND COALESCE(a.rejected, 0) = 0
    AND COALESCE(a.thumbs_down, 0) = 0
    AND (
      (COALESCE(a.hidden, 0) = 0 AND COALESCE(a.read, 0) = 0)
      OR COALESCE(a.saved, 0) = 1
    )`;
  const readyArticleEligibleClause = `a.cleared_at IS NULL
    AND COALESCE(a.rejected, 0) = 0
    AND COALESCE(a.thumbs_down, 0) = 0
    AND ${sqlArticleEligibleForBackgroundAi('a', 'am', recentStaleCutoffSql)}`;

  const truncationFilterSql = options.preservePermanentTruncation
    ? `AND NOT ${sqlHasPermanentTruncationFailure('a', 'am')}`
    : '';

  const candidateRows = db
    .prepare(
      `SELECT a.id, a.hidden, f.enabled AS feed_enabled, am.analysis_status
       FROM article_ai_metadata am
       JOIN articles a ON a.id = am.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE am.analysis_status IN ('failed', 'skipped')
         AND ${cheapArticleEligibleClause}
         ${truncationFilterSql}
         AND CASE
               WHEN ${cheapArticleEligibleClause}
               THEN ${sqlArticleHasReadableText('a')}
               ELSE 0
             END = 1`,
    )
    .all() as Array<{
    id: string;
    hidden: number | null;
    feed_enabled: number | null;
    analysis_status: string;
  }>;

  const enabledResetIds: string[] = [];
  const pausedRecoverableFailedIds: string[] = [];
  for (const row of candidateRows) {
    if (row.hidden && hasExplicitHide(row.id, db)) {
      continue;
    }
    if (row.feed_enabled) {
      if (canAnalyzeExistingArticle(row.id, { interactive: false, now, db })) {
        enabledResetIds.push(row.id);
      }
    } else if (row.analysis_status === 'failed') {
      pausedRecoverableFailedIds.push(row.id);
    }
  }

  if (enabledResetIds.length > 0) {
    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_status = 'pending',
           analysis_error = '',
           processed_at = NULL
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status IN ('failed', 'skipped')`,
    ).run(JSON.stringify(enabledResetIds));
  }

  if (pausedRecoverableFailedIds.length > 0) {
    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_status = 'skipped',
           analysis_error = '',
           processed_at = COALESCE(processed_at, ?)
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status = 'failed'`,
    ).run(now, JSON.stringify(pausedRecoverableFailedIds));
  }

  const readyErrorRows = db
    .prepare(
      `SELECT a.id, a.hidden, a.saved, f.enabled AS feed_enabled
       FROM article_ai_metadata am
       JOIN articles a ON a.id = am.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE am.analysis_status = 'ready'
         AND COALESCE(am.analysis_error, '') != ''
         AND ${readyArticleEligibleClause}
         ${truncationFilterSql}
         AND CASE
               WHEN ${readyArticleEligibleClause}
               THEN ${sqlArticleHasReadableText('a')}
               ELSE 0
             END = 1`,
    )
    .all() as Array<{
    id: string;
    hidden: number | null;
    saved: number | null;
    feed_enabled: number | null;
  }>;

  const readyClearIds: string[] = [];
  for (const row of readyErrorRows) {
    if (!row.feed_enabled) continue;
    if (row.hidden && hasExplicitHide(row.id, db)) continue;
    const interactive =
      Boolean(row.hidden) &&
      !row.saved &&
      hasInteractiveCrawlUpgrade(row.id, db);
    if (canAnalyzeExistingArticle(row.id, { interactive, now, db })) {
      readyClearIds.push(row.id);
    }
  }

  if (readyClearIds.length > 0) {
    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_error = ''
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status = 'ready'`,
    ).run(JSON.stringify(readyClearIds));
  }

  const failedJobRows = db
    .prepare(
      `SELECT j.id AS job_id,
              a.id AS article_id,
              a.hidden AS hidden
       FROM jobs j
       LEFT JOIN articles a ON a.id = CASE
         WHEN json_valid(j.payload) = 1
         THEN json_extract(j.payload, '$.articleId')
       END
       LEFT JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE j.type = 'ai_process'
         AND j.status = 'failed'
         ${
           options.preservePermanentTruncation
             ? `AND COALESCE(
                  CASE WHEN json_valid(j.result) = 1
                       THEN json_extract(j.result, '$.truncation') END,
                  0
                ) != 1
                AND COALESCE(
                  CASE WHEN json_valid(j.result) = 1
                       THEN json_extract(j.result, '$.permanentTruncation') END,
                  0
                ) != 1
                AND lower(COALESCE(j.error_message, '')) NOT LIKE '%truncat%'
                AND lower(COALESCE(j.error_message, '')) NOT LIKE '%output limit%'
                AND lower(COALESCE(j.error_message, '')) NOT LIKE '%token limit%'
                AND (a.id IS NULL OR NOT ${sqlHasPermanentTruncationFailure('a', 'am')})`
             : ''
         }
         AND (
           a.id IS NULL
           OR (
             (${cheapArticleEligibleClause} OR (am.analysis_status = 'ready' AND ${readyArticleEligibleClause}))
             AND CASE
                   WHEN (${cheapArticleEligibleClause} OR (am.analysis_status = 'ready' AND ${readyArticleEligibleClause}))
                   THEN ${sqlArticleHasReadableText('a')}
                   ELSE 0
                 END = 1
           )
         )`,
    )
    .all() as Array<{
    job_id: string;
    article_id: string | null;
    hidden: number | null;
  }>;

  const deletableJobIds = failedJobRows
    .filter(
      (row) =>
        row.article_id == null ||
        !row.hidden ||
        !hasExplicitHide(row.article_id, db),
    )
    .map((row) => row.job_id);

  if (deletableJobIds.length > 0) {
    db.prepare(
      `DELETE FROM jobs
       WHERE type = 'ai_process'
         AND status = 'failed'
         AND id IN (SELECT value FROM json_each(?))`,
    ).run(JSON.stringify(deletableJobIds));
  }
}

function settleRemainingIneligiblePendingMetadata(
  db: ReturnType<typeof getDb>,
  now: number,
): void {
  const pendingRows = db
    .prepare(
      `SELECT article_id
       FROM article_ai_metadata
       WHERE analysis_status = 'pending'`,
    )
    .all() as Array<{ article_id: string }>;
  if (pendingRows.length === 0) return;

  settlePendingAiMetadataIfIneligibleForArticles(
    pendingRows.map((row) => row.article_id),
    now,
    db,
  );

  const textlessPendingRows = db
    .prepare(
      `SELECT am.article_id
       FROM article_ai_metadata am
       JOIN articles a ON a.id = am.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE am.analysis_status = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'ai_process'
             AND j.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END = am.article_id
         )
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
         AND NOT ${sqlArticleHasReadableText('a')}`,
    )
    .all() as Array<{ article_id: string }>;

  for (const row of textlessPendingRows) {
    settlePendingAiMetadataAsSkipped(row.article_id, now, db);
  }
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  if (body.retryFailed === true && Object.keys(body).length === 1) {
    const db = getDb();

    const activeConfig = db
      .prepare(
        `SELECT provider_id, model_id, custom_base_url, api_key_encrypted,
                api_key_nonce
         FROM provider_configs WHERE enabled = 1
         ORDER BY updated_at DESC, id DESC LIMIT 1`,
      )
      .get() as
      | {
          provider_id: string;
          model_id: string;
          custom_base_url: string | null;
          api_key_encrypted: string | null;
          api_key_nonce: string | null;
        }
      | undefined;
    if (
      activeConfig &&
      isProviderCredentialsUnreadable(
        activeConfig.api_key_encrypted,
        activeConfig.api_key_nonce,
      )
    ) {
      return Response.json(
        { error: UNREADABLE_AI_CREDENTIALS_ERROR },
        { status: 409 },
      );
    }
    if (
      !activeConfig ||
      !hasUsableProviderAuth(
        activeConfig.api_key_encrypted,
        activeConfig.api_key_nonce,
        activeConfig.custom_base_url,
      )
    ) {
      return Response.json(
        { error: 'Configure an AI provider before retrying.' },
        { status: 409 },
      );
    }

    let provider;
    let catalogUnavailable = false;
    const activeIsCustom = isCustomAiProviderId(activeConfig.provider_id);
    if (!activeIsCustom) {
      try {
        provider = await getProvider(activeConfig.provider_id);
      } catch {
        provider = undefined;
        catalogUnavailable = true;
      }
    }
    const persistedFallback =
      !activeIsCustom &&
      !provider &&
      catalogUnavailable &&
      !activeConfig.custom_base_url
        ? readPersistedCatalogProviderSnapshot(activeConfig.provider_id, db)
        : null;
    const hasValidModelId = isValidCustomModelId(activeConfig.model_id.trim());
    if (
      !activeIsCustom &&
      !provider &&
      catalogUnavailable &&
      !activeConfig.custom_base_url &&
      !persistedFallback &&
      hasValidModelId
    ) {
      return Response.json(
        {
          error:
            'AI provider catalog (models.dev) is temporarily unreachable. Please retry shortly.',
          retryable: true,
        },
        { status: 503 },
      );
    }
    const currentModelAvailable = Boolean(
      (activeIsCustom
        ? Boolean(activeConfig.custom_base_url)
        : Boolean(
            provider || persistedFallback || activeConfig.custom_base_url,
          )) && hasValidModelId,
    );
    if (!currentModelAvailable) {
      return Response.json(
        {
          error:
            'Choose a supported model or add a custom base URL before retrying.',
        },
        { status: 409 },
      );
    }

    const retryNow = Date.now();
    const recentStaleCutoffSql = String(
      Math.floor(retryNow - RECENT_AI_STALE_UPGRADE_WINDOW_MS),
    );
    markTrackedReadyRowsWithChangedPromptsStale(db, retryNow);

    const candidates = db
      .prepare(
        `WITH retry_evidence(article_id, changed_at) AS MATERIALIZED (
           SELECT article_id, COALESCE(processed_at, created_at)
           FROM article_ai_metadata
           WHERE analysis_status IN ('pending', 'failed', 'skipped')
           UNION ALL
           SELECT am.article_id, COALESCE(am.processed_at, am.created_at)
           FROM article_ai_metadata am
           WHERE am.analysis_status = 'ready'
             AND (
               am.processed_at IS NULL
               OR EXISTS (
                 SELECT 1 FROM jobs c
                 WHERE c.type = 'article_crawl' AND c.status = 'completed'
                   AND CASE WHEN json_valid(c.payload) = 1
                            THEN json_extract(c.payload, '$.articleId') END = +am.article_id
                   AND CASE WHEN json_valid(c.result) = 1
                            THEN json_extract(c.result, '$.upgraded') END = 1
                   AND COALESCE(
                     CASE WHEN json_valid(c.result) = 1
                          THEN json_extract(c.result, '$.promptUnchanged') END,
                     0
                   ) != 1
                   AND COALESCE(c.completed_at, c.created_at) > am.processed_at
               )
             )
           UNION ALL
           SELECT CASE
                    WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId')
                  END,
                  COALESCE(completed_at, created_at)
           FROM jobs
           WHERE type = 'ai_process' AND status = 'failed'
         )
         SELECT a.id AS article_id, a.feed_id, a.title, a.author, a.categories,
                a.summary, a.content, a.hidden, a.saved, a.read,
                am.id AS metadata_id, am.created_at AS metadata_created_at,
                am.analysis_status, am.processed_at
         FROM retry_evidence e
         CROSS JOIN articles a ON a.id = e.article_id
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_ai_metadata am ON am.article_id = a.id
         WHERE f.enabled = 1 AND a.cleared_at IS NULL
           AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0
           AND (
             ${sqlArticleEligibleForBackgroundAi('a', 'am', recentStaleCutoffSql)}
             OR ${buildPureHideOnOpenWhereClause('a')}
             OR EXISTS (
               SELECT 1 FROM jobs c_interactive
               WHERE c_interactive.type = 'article_crawl'
                 AND c_interactive.status = 'completed'
                 AND CASE WHEN json_valid(c_interactive.payload) = 1
                          THEN json_extract(c_interactive.payload, '$.articleId') END = +a.id
                 AND CASE WHEN json_valid(c_interactive.result) = 1
                          THEN json_extract(c_interactive.result, '$.upgraded') END = 1
                 AND CASE WHEN json_valid(c_interactive.result) = 1
                          THEN json_extract(c_interactive.result, '$.source') END IN ('app_open', 'manual', 'archive')
             )
           )
           AND (
             am.analysis_status IS NULL
             OR am.analysis_status NOT IN ('ready', 'skipped')
             OR length(strip_html(COALESCE(a.summary, ''))) > 0
             OR length(strip_html(COALESCE(a.content, ''))) > 0
           )
           AND (
             am.analysis_status IS NULL OR am.analysis_status <> 'ready'
             OR ((COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1) AND (
               am.processed_at IS NULL OR EXISTS (
                 SELECT 1 FROM jobs c
                 WHERE c.type = 'article_crawl' AND c.status = 'completed'
                   AND CASE WHEN json_valid(c.payload) = 1
                            THEN json_extract(c.payload, '$.articleId') END = +a.id
                   AND CASE WHEN json_valid(c.result) = 1
                            THEN json_extract(c.result, '$.upgraded') END = 1
                   AND COALESCE(
                     CASE WHEN json_valid(c.result) = 1
                          THEN json_extract(c.result, '$.promptUnchanged') END,
                     0
                   ) != 1
                   AND COALESCE(c.completed_at, c.created_at) > am.processed_at
               )
             ))
             OR (${buildPureHideOnOpenWhereClause('a')} AND (
               am.processed_at IS NULL OR EXISTS (
                 SELECT 1 FROM jobs c
                 WHERE c.type = 'article_crawl' AND c.status = 'completed'
                   AND CASE WHEN json_valid(c.payload) = 1
                            THEN json_extract(c.payload, '$.articleId') END = +a.id
                   AND CASE WHEN json_valid(c.result) = 1
                            THEN json_extract(c.result, '$.upgraded') END = 1
                   AND COALESCE(
                     CASE WHEN json_valid(c.result) = 1
                          THEN json_extract(c.result, '$.promptUnchanged') END,
                     0
                   ) != 1
                   AND CASE WHEN json_valid(c.result) = 1
                            THEN json_extract(c.result, '$.source') END IN ('app_open', 'manual', 'archive')
                   AND COALESCE(c.completed_at, c.created_at) > am.processed_at
               )
             ))
           )
           AND NOT EXISTS (
             SELECT 1 FROM jobs active
             WHERE active.type IN ('ai_process', 'article_crawl')
               AND active.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(active.payload) = 1
                        THEN json_extract(active.payload, '$.articleId') END = +a.id
           )
         GROUP BY a.id
         ORDER BY MAX(e.changed_at) DESC
         LIMIT 50`,
      )
      .all() as Array<{
      article_id: string;
      feed_id: string;
      title: string | null;
      author: string | null;
      categories: string | null;
      summary: string | null;
      content: string | null;
      hidden: number | null;
      saved: number | null;
      read: number | null;
      metadata_id: string | null;
      metadata_created_at: number | null;
      analysis_status: string | null;
      processed_at: number | null;
    }>;

    const preFiltered = candidates.filter((article) => {
      if (
        (article.analysis_status === 'ready' ||
          article.analysis_status === 'skipped') &&
        !hasArticleAnalysisText(article.summary, article.content)
      ) {
        return false;
      }
      if (
        article.analysis_status === 'ready' &&
        article.processed_at != null &&
        article.metadata_id &&
        article.metadata_created_at != null &&
        hasMatchingPersistedPromptSnapshot(db, article.article_id, {
          metadataId: article.metadata_id,
          metadataCreatedAt: article.metadata_created_at,
          title: article.title,
          author: article.author,
          categories: article.categories,
          summary: article.summary,
          content: article.content,
        })
      ) {
        return false;
      }
      return true;
    });

    if (preFiltered.length === 0) {
      getProviderCooldown(AI_PROCESS_JOB_TYPE, db, retryNow);
      return Response.json({ success: true, queued: 0, limit: 25 });
    }

    const hiddenCandidateIds = preFiltered
      .filter((article) => Boolean(article.hidden))
      .map((article) => article.article_id);
    const pureHideOnOpenIds = getPureHideOnOpenArticleIds(
      hiddenCandidateIds,
      db,
    );

    const queued = db
      .transaction(() => {
        getProviderCooldown(AI_PROCESS_JOB_TYPE, db, retryNow);

        const retryBatchItems: AiRetryBatchCandidate[] = [];
        let markReadyStale: ReturnType<typeof db.prepare> | null = null;

        for (const article of preFiltered) {
          const isHidden = Boolean(article.hidden);
          const isRead = Boolean(article.read);
          const isSaved = Boolean(article.saved);
          const isHiddenUnsaved = isHidden && !isSaved;
          const isReadOrHiddenUnsaved = !isSaved && (isHidden || isRead);
          let interactive = false;

          if (isHidden || isRead) {
            if (isReadOrHiddenUnsaved) {
              interactive =
                (isHiddenUnsaved &&
                  pureHideOnOpenIds.has(article.article_id)) ||
                hasInteractiveCrawlUpgrade(article.article_id, db);
              if (
                isHiddenUnsaved &&
                article.analysis_status === 'ready' &&
                article.processed_at != null &&
                interactive &&
                !hasExplicitHide(article.article_id, db)
              ) {
                markReadyStale ??= db.prepare(
                  `UPDATE article_ai_metadata
                   SET analysis_error = '', processed_at = NULL
                   WHERE article_id = ? AND analysis_status = 'ready'`,
                );
                markReadyStale.run(article.article_id);
              }
            }
            if (
              !canAnalyzeExistingArticle(article.article_id, {
                interactive,
                now: retryNow,
                db,
              })
            ) {
              continue;
            }
          }

          retryBatchItems.push({
            articleId: article.article_id,
            feedId: article.feed_id,
            manual: true,
            ...(interactive && isReadOrHiddenUnsaved
              ? { interactive: true }
              : {}),
          });
          if (retryBatchItems.length >= 25) break;
        }

        if (retryBatchItems.length === 0) return 0;

        const queuedIds = enqueueAiRetryBatch(retryBatchItems, {
          now: retryNow,
          limit: 25,
          db,
          trustedHiddenEligibility: true,
        });
        if (queuedIds.length === 0) return 0;

        const queuedIdsJson = JSON.stringify(queuedIds);
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'ai_process' AND status = 'failed'
             AND CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.articleId') END IN (
                   SELECT value FROM json_each(?)
                 )`,
        ).run(queuedIdsJson);
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = CASE
                 WHEN analysis_status = 'ready' THEN 'ready'
                 ELSE 'pending'
               END,
               analysis_error = '',
               processed_at = NULL
           WHERE article_id IN (SELECT value FROM json_each(?))
             AND analysis_status IN ('ready', 'failed', 'skipped', 'pending')`,
        ).run(queuedIdsJson);

        return queuedIds.length;
      })
      .immediate();

    if (queued > 0) wakePoller();
    return Response.json({ success: true, queued, limit: 25 });
  }

  const {
    providerId,
    modelId,
    config,
    customBaseUrl,
    confirmCustomBaseUrl,
    replaceUnreadableCredentials,
    enabled,
    clear,
    preferredReadingLanguage,
  } = body as {
    providerId: unknown;
    modelId: unknown;
    config?: unknown;
    customBaseUrl?: unknown;
    confirmCustomBaseUrl?: unknown;
    replaceUnreadableCredentials?: unknown;
    enabled?: unknown;
    clear?: unknown;
    preferredReadingLanguage?: unknown;
  };

  if (
    preferredReadingLanguage !== undefined &&
    providerId === undefined &&
    modelId === undefined &&
    config === undefined &&
    customBaseUrl === undefined &&
    enabled === undefined &&
    clear === undefined
  ) {
    if (typeof preferredReadingLanguage !== 'string') {
      return Response.json(
        {
          error:
            'Preferred reading language must be a valid BCP-47 language tag (e.g. "en", "es", "ja").',
        },
        { status: 400 },
      );
    }
    const normalized = setPreferredReadingLanguage(
      preferredReadingLanguage,
      Date.now(),
      getDb(),
    );
    if (!normalized) {
      return Response.json(
        {
          error:
            'Preferred reading language must be a valid BCP-47 language tag (e.g. "en", "es", "ja").',
        },
        { status: 400 },
      );
    }
    return Response.json({
      success: true,
      preferredReadingLanguage: normalized,
    });
  }

  if (
    typeof enabled === 'boolean' &&
    providerId === undefined &&
    modelId === undefined
  ) {
    const now = Date.now();
    const db = getDb();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(String(enabled), now);
      advanceAiConfigRevision(now, db);
    })();
    if (enabled) {
      enqueueAiBackfill({ now, limit: 25 });
    }
    settleRemainingIneligiblePendingMetadata(db, now);
    wakePoller();
    return Response.json({ success: true, aiEnabled: enabled });
  }

  if (
    clear === true &&
    providerId === undefined &&
    modelId === undefined &&
    config === undefined &&
    customBaseUrl === undefined
  ) {
    const db = getDb();
    const now = Date.now();
    db.transaction(() => {
      const currentActive = db
        .prepare(
          'SELECT provider_id, model_id FROM provider_configs WHERE enabled = 1 ORDER BY updated_at DESC, id DESC LIMIT 1',
        )
        .get() as { provider_id: string; model_id: string } | undefined;
      if (currentActive) {
        db.prepare(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ('ai_last_configured_model', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(`${currentActive.provider_id}\n${currentActive.model_id}`, now);
      }
      const storedCredentials = db
        .prepare(
          'SELECT api_key_encrypted, api_key_nonce FROM provider_configs',
        )
        .all() as Array<{
        api_key_encrypted: string | null;
        api_key_nonce: string | null;
      }>;
      if (
        storedCredentials.some(({ api_key_encrypted, api_key_nonce }) =>
          isProviderCredentialsUnreadable(api_key_encrypted, api_key_nonce),
        )
      ) {
        clearPersistedPromptSnapshots(db);
      }
      const deleted = db.prepare('DELETE FROM provider_configs').run();
      db.prepare(
        `DELETE FROM app_settings
         WHERE key IN (?, 'provider_cooldown_ai_process_secret_fingerprint', ?)`,
      ).run(
        AI_SECRET_KEY_FINGERPRINT_SETTING,
        AI_PROVIDER_CATALOG_SNAPSHOT_SETTING,
      );
      if (deleted.changes > 0) {
        advanceAiConfigRevision(now, db);
      } else {
        db.prepare(
          "DELETE FROM app_settings WHERE key IN ('provider_cooldown_ai_process', 'provider_cooldown_ai_digest')",
        ).run();
      }
      settleRemainingIneligiblePendingMetadata(db, now);
    })();
    wakePoller();
    return Response.json({ success: true, cleared: true });
  }

  const confirmedRevision =
    replaceUnreadableCredentials === true ? getAiConfigRevision() : null;
  const validation = await resolveValidatedAiConfigRequest(
    {
      providerId,
      modelId,
      config,
      customBaseUrl,
      confirmCustomBaseUrl,
      replaceUnreadableCredentials,
    },
    {
      unreadableCredentialsPolicy: 'all_rows',
      requireResolvedBaseUrl: false,
      allowCatalogUnavailableWithExisting: true,
      redactUrlError: false,
    },
  );
  if (!validation.ok) {
    return Response.json(
      { error: validation.error },
      { status: validation.status },
    );
  }

  const {
    db,
    providerId: providerIdValue,
    modelId: modelIdValue,
    safeConfig,
    previousActive,
    existing,
    inspectedExisting,
    existingCredentials,
    provider,
    requiredEnvVars,
    validatedBaseUrl,
    replaceUnreadableCredentials: allowReplaceUnreadable,
  } = validation;

  const lastConfiguredModelRow = db
    .prepare(
      "SELECT value FROM app_settings WHERE key = 'ai_last_configured_model'",
    )
    .get() as { value: string } | undefined;
  const previousModelKey = previousActive
    ? `${previousActive.provider_id}\n${previousActive.model_id}`
    : typeof lastConfiguredModelRow?.value === 'string'
      ? lastConfiguredModelRow.value
      : null;
  const nextModelKey = `${providerIdValue}\n${modelIdValue}`;
  const modelChanged =
    previousModelKey !== null && previousModelKey !== nextModelKey;

  const credentialsToStore = mergeProviderCredentials(
    existingCredentials,
    safeConfig,
    requiredEnvVars,
  );
  if (
    Object.keys(credentialsToStore).length === 0 &&
    !isLoopbackUrl(validatedBaseUrl)
  ) {
    return Response.json(
      {
        error: 'Enter a provider credential before saving this configuration.',
      },
      { status: 400 },
    );
  }

  const credentialsChanged =
    inspectedExisting.isUnreadable ||
    JSON.stringify(existingCredentials) !== JSON.stringify(credentialsToStore);
  let encrypted: string | undefined;
  let nonce: string | undefined;
  if (Object.keys(credentialsToStore).length > 0) {
    if (Object.keys(safeConfig).length > 0 || !existing || credentialsChanged) {
      const result = encrypt(JSON.stringify(credentialsToStore));
      encrypted = result.encrypted;
      nonce = result.nonce;
    }
  } else if (!existing || credentialsChanged) {
    encrypted = '';
    nonce = '';
  }

  const previousActiveCredentials = previousActive
    ? decryptProviderCredentials(
        previousActive.api_key_encrypted,
        previousActive.api_key_nonce,
      )
    : {};
  const configChanged =
    !previousActive ||
    previousActive.provider_id !== providerIdValue ||
    previousActive.model_id !== modelIdValue ||
    (previousActive.custom_base_url ?? null) !== validatedBaseUrl ||
    JSON.stringify(previousActiveCredentials) !==
      JSON.stringify(credentialsToStore);

  const now = Date.now();
  const secretFingerprint = getAiSecretKeyFingerprint();
  let conflictDetectedInTx = false;
  let staleConfirmation = false;
  db.transaction(() => {
    if (
      confirmedRevision !== null &&
      getAiConfigRevision(db) !== confirmedRevision
    ) {
      staleConfirmation = true;
      return;
    }
    const currentRows = db
      .prepare(
        'SELECT id, api_key_encrypted, api_key_nonce FROM provider_configs',
      )
      .all() as Array<{
      id: string;
      api_key_encrypted: string | null;
      api_key_nonce: string | null;
    }>;
    const unreadableRowIds = currentRows
      .filter((row) =>
        isProviderCredentialsUnreadable(
          row.api_key_encrypted,
          row.api_key_nonce,
        ),
      )
      .map((row) => row.id);
    if (
      unreadableRowIds.length > 0 &&
      (!allowReplaceUnreadable ||
        (!isLoopbackUrl(validatedBaseUrl) &&
          (encrypted === undefined || nonce === undefined)))
    ) {
      conflictDetectedInTx = true;
      return;
    }

    const purgedUnreadableRows = unreadableRowIds.length > 0;
    let existingDeleted = false;
    if (purgedUnreadableRows) {
      const deleteUnreadableRow = db.prepare(
        'DELETE FROM provider_configs WHERE id = ?',
      );
      for (const id of unreadableRowIds) {
        deleteUnreadableRow.run(id);
        if (existing && id === existing.id) {
          existingDeleted = true;
        }
      }
      clearPersistedPromptSnapshots(db);
      db.prepare(
        `DELETE FROM app_settings
         WHERE key IN (?, 'provider_cooldown_ai_process_secret_fingerprint')`,
      ).run(AI_SECRET_KEY_FINGERPRINT_SETTING);
    }

    let activeId: string;
    if (existing && !existingDeleted) {
      activeId = existing.id;
      if (encrypted !== undefined && nonce !== undefined) {
        db.prepare(
          'UPDATE provider_configs SET model_id = ?, api_key_encrypted = ?, api_key_nonce = ?, custom_base_url = ?, enabled = 1, updated_at = ? WHERE id = ?',
        ).run(
          modelIdValue,
          encrypted,
          nonce,
          validatedBaseUrl,
          now,
          existing.id,
        );
      } else {
        db.prepare(
          'UPDATE provider_configs SET model_id = ?, custom_base_url = ?, enabled = 1, updated_at = ? WHERE id = ?',
        ).run(modelIdValue, validatedBaseUrl, now, existing.id);
      }
    } else {
      activeId = crypto.randomUUID();
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        activeId,
        providerIdValue,
        modelIdValue,
        encrypted || '',
        nonce || '',
        validatedBaseUrl,
        now,
        now,
      );
    }

    db.prepare('UPDATE provider_configs SET enabled = 0 WHERE id != ?').run(
      activeId,
    );
    db.prepare(
      'DELETE FROM provider_configs WHERE provider_id = ? AND id != ?',
    ).run(providerIdValue, activeId);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_last_configured_model', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(nextModelKey, now);
    if (!isCustomAiProviderId(providerIdValue) && provider) {
      savePersistedCatalogProviderSnapshot(provider, modelIdValue, now, db);
    } else if (
      isCustomAiProviderId(providerIdValue) ||
      !readPersistedCatalogProviderSnapshot(providerIdValue, db)
    ) {
      clearPersistedCatalogProviderSnapshot(db);
    }
    if (secretFingerprint) {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(AI_SECRET_KEY_FINGERPRINT_SETTING, secretFingerprint, now);
    } else {
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(
        AI_SECRET_KEY_FINGERPRINT_SETTING,
      );
    }
    db.prepare(
      "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process_secret_fingerprint'",
    ).run();

    if (configChanged || purgedUnreadableRows) {
      advanceAiConfigRevision(now, db);
    } else {
      db.prepare(
        "DELETE FROM app_settings WHERE key IN ('provider_cooldown_ai_process', 'provider_cooldown_ai_digest')",
      ).run();
    }

    if (modelChanged) {
      resetEligibleFailedAndSkippedAiMetadata(db, now, {
        preservePermanentTruncation: false,
      });
    } else if (
      configChanged ||
      purgedUnreadableRows ||
      Object.keys(safeConfig).length > 0 ||
      (previousActive &&
        (previousActive.custom_base_url ?? null) !== validatedBaseUrl)
    ) {
      resetEligibleFailedAndSkippedAiMetadata(db, now, {
        preservePermanentTruncation: true,
      });
    }
  })();
  if (staleConfirmation) {
    return Response.json(
      {
        error:
          'AI settings changed during confirmation. Reload settings and try again.',
      },
      { status: 409 },
    );
  }
  if (conflictDetectedInTx) {
    return Response.json(
      { error: UNREADABLE_AI_CREDENTIALS_ERROR },
      { status: 409 },
    );
  }

  enqueueAiBackfill({ now, limit: 25 });
  settleRemainingIneligiblePendingMetadata(db, now);
  wakePoller();

  return Response.json({ success: true });
};

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const allSavedRows = db
    .prepare(
      'SELECT id, provider_id, model_id, custom_base_url, enabled, api_key_encrypted, api_key_nonce FROM provider_configs ORDER BY enabled DESC, updated_at DESC, id DESC',
    )
    .all() as Array<{
    id: string;
    provider_id: string;
    model_id: string;
    custom_base_url: string | null;
    enabled: number;
    api_key_encrypted: string | null;
    api_key_nonce: string | null;
  }>;
  const savedByProvider = new Map<
    string,
    {
      id: string;
      provider_id: string;
      model_id: string;
      custom_base_url: string | null;
      enabled: number;
      has_api_key: boolean;
      credentials_unreadable: boolean;
    }
  >();
  const unreadableProviderIdSet = new Set<string>();
  for (const row of allSavedRows) {
    const inspected = inspectProviderCredentials(
      row.api_key_encrypted,
      row.api_key_nonce,
    );
    if (inspected.isUnreadable) {
      unreadableProviderIdSet.add(row.provider_id);
    }
    const prev = savedByProvider.get(row.provider_id);
    if (!prev) {
      savedByProvider.set(row.provider_id, {
        id: row.id,
        provider_id: row.provider_id,
        model_id: row.model_id,
        custom_base_url: row.custom_base_url,
        enabled: row.enabled,
        has_api_key: inspected.hasCredentials,
        credentials_unreadable: inspected.isUnreadable,
      });
    } else {
      if (!prev.has_api_key && inspected.hasCredentials) {
        prev.has_api_key = true;
      }
      if (inspected.isUnreadable) {
        prev.credentials_unreadable = true;
      }
    }
  }
  const unreadableProviderIds = Array.from(unreadableProviderIdSet);
  const hasUnreadableCredentials = unreadableProviderIds.length > 0;
  const configRows = allSavedRows
    .filter((row) => row.enabled === 1)
    .slice(0, 1);
  const configs = configRows.map((config) => {
    const inspected = inspectProviderCredentials(
      config.api_key_encrypted,
      config.api_key_nonce,
    );
    return {
      id: config.id,
      provider_id: config.provider_id,
      model_id: config.model_id,
      custom_base_url: config.custom_base_url,
      enabled: config.enabled,
      has_api_key: inspected.hasCredentials,
      credentials_unreadable: inspected.isUnreadable,
      model_available: false,
    };
  });
  const activeIsCustom = Boolean(
    configs[0] && isCustomAiProviderId(configs[0].provider_id),
  );
  let activeProvider;
  let activeCatalogUnavailable = false;
  if (configs[0] && !activeIsCustom) {
    try {
      activeProvider = await getProvider(configs[0].provider_id);
    } catch {
      activeProvider = undefined;
      activeCatalogUnavailable = true;
    }
  }
  const activePersistedFallback =
    configs[0] &&
    !activeIsCustom &&
    !activeProvider &&
    activeCatalogUnavailable &&
    !configs[0].custom_base_url
      ? readPersistedCatalogProviderSnapshot(configs[0].provider_id, db)
      : null;
  const activeModelAvailable = Boolean(
    configs[0] &&
    (activeIsCustom
      ? Boolean(configs[0].custom_base_url)
      : Boolean(
          activeProvider ||
          activePersistedFallback ||
          configs[0].custom_base_url,
        )) &&
    isValidCustomModelId(configs[0].model_id.trim()),
  );
  if (configs[0]) configs[0].model_available = activeModelAvailable;

  const setting = db
    .prepare("SELECT value FROM app_settings WHERE key = 'ai_enabled'")
    .get() as { value: string } | undefined;
  const statuses = db
    .prepare(
      `SELECT analysis_status, COUNT(*) AS count
       FROM article_ai_metadata
       GROUP BY analysis_status`,
    )
    .all() as Array<{ analysis_status: string; count: number }>;
  const analysisCounts = {
    pending: 0,
    ready: 0,
    failed: 0,
    skipped: 0,
  };
  for (const row of statuses) {
    if (row.analysis_status in analysisCounts) {
      analysisCounts[row.analysis_status as keyof typeof analysisCounts] =
        Number(row.count) || 0;
    }
  }
  const activeJobRows = db
    .prepare(
      `SELECT status, COUNT(*) AS count
       FROM jobs
       WHERE type = 'ai_process' AND status IN ('queued', 'processing')
       GROUP BY status`,
    )
    .all() as Array<{ status: 'queued' | 'processing'; count: number }>;
  const failedJobCount = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM jobs j
       JOIN articles a ON a.id = CASE
         WHEN json_valid(j.payload) = 1
         THEN json_extract(j.payload, '$.articleId')
       END
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE j.type = 'ai_process' AND j.status = 'failed'
         AND NOT EXISTS (
           SELECT 1 FROM jobs active_ai
           WHERE active_ai.type = 'ai_process'
             AND active_ai.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(active_ai.payload) = 1
                      THEN json_extract(active_ai.payload, '$.articleId') END = +a.id
         )
         AND (
           (
             am.analysis_status IS NULL
             AND (
               ${sqlAiFailedJobMatchesCurrentRefresh('j', 'a', '+a.id')}
               OR ${sqlAiIdentityUnavailableFailureActive('j', 'a', '+a.id')}
             )
           )
           OR am.analysis_status IN ('failed', 'skipped')
           OR (
             am.analysis_status = 'ready'
             AND (
               (
                 ${sqlAiFailedJobMatchesCurrentRefresh('j', 'a', '+a.id')}
                 AND (
                   ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}
                   OR (
                     am.processed_at IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM jobs c
                       WHERE c.type = 'article_crawl'
                         AND c.status = 'completed'
                         AND CASE WHEN json_valid(c.payload) = 1
                                  THEN json_extract(c.payload, '$.articleId') END = +a.id
                         AND CASE WHEN json_valid(c.result) = 1
                                  THEN json_extract(c.result, '$.upgraded') END = 1
                         AND COALESCE(
                           CASE WHEN json_valid(c.result) = 1
                                THEN json_extract(c.result, '$.promptUnchanged') END,
                           0
                         ) != 1
                         AND COALESCE(c.completed_at, c.created_at) > am.processed_at
                     )
                   )
                 )
               )
               OR (
                 ${sqlAiIdentityUnavailableFailureActive('j', 'a', '+a.id')}
                 AND (
                   am.processed_at IS NULL
                   OR (
                     COALESCE(j.completed_at, j.created_at, 0) > am.processed_at
                     AND EXISTS (
                       SELECT 1 FROM jobs c
                       WHERE c.type = 'article_crawl'
                         AND c.status = 'completed'
                         AND CASE WHEN json_valid(c.payload) = 1
                                  THEN json_extract(c.payload, '$.articleId') END = +a.id
                         AND CASE WHEN json_valid(c.result) = 1
                                  THEN json_extract(c.result, '$.upgraded') END = 1
                         AND COALESCE(
                           CASE WHEN json_valid(c.result) = 1
                                THEN json_extract(c.result, '$.promptUnchanged') END,
                           0
                         ) != 1
                         AND COALESCE(c.completed_at, c.created_at) > am.processed_at
                     )
                   )
                 )
               )
             )
           )
         )`,
    )
    .get() as { count: number };
  const aiJobCounts = {
    queued: 0,
    processing: 0,
    failed: Number(failedJobCount.count) || 0,
  };
  for (const row of activeJobRows) {
    aiJobCounts[row.status] = Number(row.count) || 0;
  }
  const unindexedQueuedAiRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM jobs j
       WHERE j.type = 'ai_process'
         AND j.status IN ('queued', 'processing')
         AND NOT EXISTS (
           SELECT 1 FROM article_ai_metadata am
           WHERE am.article_id = CASE
             WHEN json_valid(j.payload) = 1
             THEN json_extract(j.payload, '$.articleId')
           END
         )`,
    )
    .get() as { count: number } | undefined;
  analysisCounts.pending += Number(unindexedQueuedAiRow?.count) || 0;
  const staleUpgradedReadyFailureSql = `(
    am.analysis_status = 'ready'
    AND am.processed_at IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM jobs active_ai
      WHERE active_ai.type = 'ai_process'
        AND active_ai.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(active_ai.payload) = 1
                 THEN json_extract(active_ai.payload, '$.articleId') END = +a.id
    )
    AND EXISTS (
      SELECT 1 FROM jobs c
      WHERE c.type = 'article_crawl'
        AND c.status = 'completed'
        AND CASE WHEN json_valid(c.payload) = 1
                 THEN json_extract(c.payload, '$.articleId') END = +a.id
        AND CASE WHEN json_valid(c.result) = 1
                 THEN json_extract(c.result, '$.upgraded') END = 1
        AND COALESCE(
          CASE WHEN json_valid(c.result) = 1
               THEN json_extract(c.result, '$.promptUnchanged') END,
          0
        ) != 1
        AND COALESCE(c.completed_at, c.created_at) > am.processed_at
    )
    AND EXISTS (
      SELECT 1 FROM jobs jf
      WHERE jf.rowid = (
        SELECT js.rowid FROM jobs js
        WHERE js.type = 'ai_process'
          AND js.status IN ('completed', 'failed')
          AND CASE WHEN json_valid(js.payload) = 1
                   THEN json_extract(js.payload, '$.articleId') END = +a.id
        ORDER BY COALESCE(js.completed_at, js.created_at) DESC, js.rowid DESC
        LIMIT 1
      )
        AND jf.status = 'failed'
        AND COALESCE(jf.completed_at, jf.created_at, 0) > am.processed_at
        AND ${sqlAiFailedJobMatchesCurrentRefresh('jf', 'a', '+a.id')}
    )
  )`;
  const identityUnavailableReadyFailureSql = `(
    am.analysis_status = 'ready'
    AND NOT EXISTS (
      SELECT 1 FROM jobs active_ai
      WHERE active_ai.type = 'ai_process'
        AND active_ai.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(active_ai.payload) = 1
                 THEN json_extract(active_ai.payload, '$.articleId') END = +a.id
    )
    AND (
      am.processed_at IS NULL
      OR EXISTS (
        SELECT 1 FROM jobs c
        WHERE c.type = 'article_crawl'
          AND c.status = 'completed'
          AND CASE WHEN json_valid(c.payload) = 1
                   THEN json_extract(c.payload, '$.articleId') END = +a.id
          AND CASE WHEN json_valid(c.result) = 1
                   THEN json_extract(c.result, '$.upgraded') END = 1
          AND COALESCE(
            CASE WHEN json_valid(c.result) = 1
                 THEN json_extract(c.result, '$.promptUnchanged') END,
            0
          ) != 1
          AND COALESCE(c.completed_at, c.created_at) > am.processed_at
      )
    )
    AND EXISTS (
      SELECT 1 FROM jobs jf
      WHERE jf.type = 'ai_process'
        AND jf.status = 'failed'
        AND CASE WHEN json_valid(jf.payload) = 1
                 THEN json_extract(jf.payload, '$.articleId') END = +a.id
        AND (
          am.processed_at IS NULL
          OR COALESCE(jf.completed_at, jf.created_at, 0) > am.processed_at
        )
        AND ${sqlAiIdentityUnavailableFailureActive('jf', 'a', '+a.id')}
    )
  )`;
  const failedReadyRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM article_ai_metadata am
       JOIN articles a ON a.id = am.article_id
       WHERE ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}
          OR ${staleUpgradedReadyFailureSql}
          OR ${identityUnavailableReadyFailureSql}`,
    )
    .get() as { count: number } | undefined;
  analysisCounts.failed += Number(failedReadyRow?.count) || 0;
  const oldestQueuedRow = db
    .prepare(
      `SELECT MIN(created_at) AS oldest
       FROM jobs
       WHERE type = 'ai_process' AND status = 'queued'`,
    )
    .get() as { oldest: number | null } | undefined;
  const now = Date.now();
  const cooldownUntil = getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now);
  const recentFailures = db
    .prepare(
      `SELECT am.article_id,
              a.title,
              f.title AS feed_title,
              CASE
                WHEN am.analysis_status = 'ready' THEN 'failed'
                ELSE am.analysis_status
              END AS analysis_status,
              COALESCE(
                NULLIF(am.analysis_error, ''),
                (
                  SELECT jf.error_message
                  FROM jobs jf
                  WHERE jf.type = 'ai_process'
                    AND jf.status = 'failed'
                    AND CASE WHEN json_valid(jf.payload) = 1
                             THEN json_extract(jf.payload, '$.articleId') END = +a.id
                  ORDER BY COALESCE(jf.completed_at, jf.created_at) DESC, jf.rowid DESC
                  LIMIT 1
                ),
                ''
              ) AS analysis_error,
              COALESCE(
                am.processed_at,
                (
                  SELECT jf.completed_at
                  FROM jobs jf
                  WHERE jf.type = 'ai_process'
                    AND jf.status = 'failed'
                    AND CASE WHEN json_valid(jf.payload) = 1
                             THEN json_extract(jf.payload, '$.articleId') END = +a.id
                  ORDER BY COALESCE(jf.completed_at, jf.created_at) DESC, jf.rowid DESC
                  LIMIT 1
                )
              ) AS processed_at
       FROM article_ai_metadata am
       JOIN articles a ON a.id = am.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE (
         am.analysis_status IN ('failed', 'skipped')
         AND COALESCE(am.analysis_error, '') != ''
       )
       OR ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}
       OR ${staleUpgradedReadyFailureSql}
       OR ${identityUnavailableReadyFailureSql}
       ORDER BY COALESCE(processed_at, am.created_at) DESC
       LIMIT 12`,
    )
    .all() as Array<{
    article_id: string;
    title: string;
    feed_title: string;
    analysis_status: 'failed' | 'skipped';
    analysis_error: string;
    processed_at: number | null;
  }>;

  return Response.json({
    configs,
    savedProviders: Array.from(savedByProvider.values()),
    hasUnreadableCredentials,
    unreadableProviderIds,
    aiEnabled: setting?.value !== 'false',
    preferredReadingLanguage: getPreferredReadingLanguage(db),
    aiConfigured: configRows.some(
      (row, index) =>
        hasUsableProviderAuth(
          row.api_key_encrypted,
          row.api_key_nonce,
          row.custom_base_url,
        ) && Boolean(configs[index]?.model_available),
    ),
    analysisCounts,
    aiJobCounts,
    oldestQueuedJobAt:
      typeof oldestQueuedRow?.oldest === 'number' &&
      Number.isFinite(oldestQueuedRow.oldest)
        ? oldestQueuedRow.oldest
        : null,
    aiCooldownUntil: cooldownUntil > now ? cooldownUntil : null,
    recentFailures: recentFailures.map((item) => {
      const sanitized = sanitizeAnalysisError(item.analysis_error);
      return {
        ...item,
        title: String(item.title || 'Untitled article').slice(0, 180),
        feed_title: String(item.feed_title || 'Unknown feed').slice(0, 100),
        analysis_error:
          sanitized ||
          (item.analysis_status === 'failed' ? 'AI enrichment failed' : ''),
      };
    }),
  });
};
