import type { RequestHandler } from './$types';
import { encrypt } from '#lib/server/ai/crypto.ts';
import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import { assertPublicNetworkUrl, SafeFetchError } from '#lib/server/network.ts';
import { getProvider } from '#lib/server/ai/models-dev.ts';
import {
  AI_PROCESS_JOB_TYPE,
  enqueueAiBackfill,
  enqueueAiProcess,
  getProviderCooldown,
} from '#lib/server/feed/job-queue.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  decryptProviderCredentials,
  hasProviderCredentials,
  mergeProviderCredentials,
} from '#lib/server/ai/credentials.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

function isValidCustomModelId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    })
  );
}

function isLoopbackHttpHost(url: URL): boolean {
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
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
    const enabled = db
      .prepare("SELECT value FROM app_settings WHERE key = 'ai_enabled'")
      .get() as { value: string } | undefined;
    if (enabled?.value === 'false') {
      return Response.json(
        { error: 'Enable background AI processing before retrying.' },
        { status: 409 },
      );
    }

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
      !activeConfig ||
      !hasProviderCredentials(
        activeConfig.api_key_encrypted,
        activeConfig.api_key_nonce,
      )
    ) {
      return Response.json(
        { error: 'Configure an AI provider before retrying.' },
        { status: 409 },
      );
    }

    let provider;
    try {
      provider = await getProvider(activeConfig.provider_id);
    } catch {
      provider = undefined;
    }
    const currentModelAvailable = Boolean(
      (provider || activeConfig.custom_base_url) &&
      isValidCustomModelId(activeConfig.model_id.trim()),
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

    const candidates = db
      .prepare(
        `SELECT article_id, feed_id, hidden, saved, analysis_status FROM (
           SELECT am.article_id, a.feed_id, a.hidden, a.saved,
                  am.analysis_status,
                  COALESCE(am.processed_at, am.created_at) AS failed_at
           FROM article_ai_metadata am
           JOIN articles a ON a.id = am.article_id
           JOIN feeds f ON f.id = a.feed_id
           WHERE f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0
             AND (
               (
                 am.analysis_status IN ('failed', 'skipped', 'pending')
                 AND (
                   COALESCE(a.hidden, 0) = 0
                   OR COALESCE(a.saved, 0) = 1
                   OR EXISTS (
                     SELECT 1 FROM jobs ic
                     WHERE ic.type = 'article_crawl'
                       AND ic.status = 'completed'
                       AND CASE WHEN json_valid(ic.payload) = 1
                                THEN json_extract(ic.payload, '$.articleId') END = +a.id
                       AND CASE WHEN json_valid(ic.result) = 1
                                THEN json_extract(ic.result, '$.upgraded') END = 1
                       AND CASE WHEN json_valid(ic.result) = 1
                                THEN json_extract(ic.result, '$.source') END IN ('app_open', 'manual', 'archive')
                   )
                 )
               )
               OR (
                 am.analysis_status = 'ready'
                 AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1)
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
                       AND COALESCE(c.completed_at, c.created_at) > am.processed_at
                   )
                 )
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs active_ai
               WHERE active_ai.type = 'ai_process'
                 AND active_ai.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(active_ai.payload) = 1
                          THEN json_extract(active_ai.payload, '$.articleId') END = +a.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs active_crawl
               WHERE active_crawl.type = 'article_crawl'
                 AND active_crawl.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(active_crawl.payload) = 1
                          THEN json_extract(active_crawl.payload, '$.articleId') END = +a.id
             )
           UNION
           SELECT a.id AS article_id, a.feed_id, a.hidden, a.saved,
                  am.analysis_status,
                  COALESCE(j.completed_at, j.created_at) AS failed_at
           FROM jobs j
           JOIN articles a ON a.id = CASE
             WHEN json_valid(j.payload) = 1
             THEN json_extract(j.payload, '$.articleId')
           END
           JOIN feeds f ON f.id = a.feed_id
           LEFT JOIN article_ai_metadata am ON am.article_id = a.id
           WHERE j.type = 'ai_process' AND j.status = 'failed'
             AND f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0
             AND (
               (
                 (am.article_id IS NULL OR am.analysis_status IN ('failed', 'skipped', 'pending'))
                 AND (
                   COALESCE(a.hidden, 0) = 0
                   OR COALESCE(a.saved, 0) = 1
                   OR EXISTS (
                     SELECT 1 FROM jobs ic
                     WHERE ic.type = 'article_crawl'
                       AND ic.status = 'completed'
                       AND CASE WHEN json_valid(ic.payload) = 1
                                THEN json_extract(ic.payload, '$.articleId') END = +a.id
                       AND CASE WHEN json_valid(ic.result) = 1
                                THEN json_extract(ic.result, '$.upgraded') END = 1
                       AND CASE WHEN json_valid(ic.result) = 1
                                THEN json_extract(ic.result, '$.source') END IN ('app_open', 'manual', 'archive')
                   )
                 )
               )
               OR (
                 am.analysis_status = 'ready'
                 AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1)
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
                       AND COALESCE(c.completed_at, c.created_at) > am.processed_at
                   )
                 )
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs active_ai
               WHERE active_ai.type = 'ai_process'
                 AND active_ai.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(active_ai.payload) = 1
                          THEN json_extract(active_ai.payload, '$.articleId') END = +a.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs active_crawl
               WHERE active_crawl.type = 'article_crawl'
                 AND active_crawl.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(active_crawl.payload) = 1
                          THEN json_extract(active_crawl.payload, '$.articleId') END = +a.id
             )
         )
         GROUP BY article_id, feed_id, hidden, saved, analysis_status
         ORDER BY MAX(failed_at) DESC
         LIMIT 25`,
      )
      .all() as Array<{
      article_id: string;
      feed_id: string;
      hidden: number | null;
      saved: number | null;
      analysis_status: string | null;
    }>;

    const retryNow = Date.now();
    getProviderCooldown(AI_PROCESS_JOB_TYPE, db, retryNow);
    let queued = 0;
    for (const article of candidates) {
      const isHiddenUnsaved = Boolean(article.hidden) && !article.saved;
      if (isHiddenUnsaved && hasExplicitHide(article.article_id)) continue;
      if (
        !enqueueAiProcess(article.article_id, {
          feedId: article.feed_id,
          now: retryNow,
          ...(isHiddenUnsaved ? { interactive: true } : {}),
        })
      ) {
        continue;
      }
      if (article.analysis_status === 'ready') {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = '', processed_at = NULL
           WHERE article_id = ? AND analysis_status = 'ready'`,
        ).run(article.article_id);
      } else {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
           WHERE article_id = ? AND analysis_status IN ('failed', 'skipped', 'pending')`,
        ).run(article.article_id);
      }
      queued += 1;
    }
    if (queued > 0) wakePoller();
    return Response.json({ success: true, queued, limit: 25 });
  }

  const { providerId, modelId, config, customBaseUrl, enabled, clear } =
    body as {
      providerId: unknown;
      modelId: unknown;
      config?: unknown;
      customBaseUrl?: unknown;
      enabled?: unknown;
      clear?: unknown;
    };

  if (
    typeof enabled === 'boolean' &&
    providerId === undefined &&
    modelId === undefined
  ) {
    const now = Date.now();
    getDb()
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(String(enabled), now);
    if (enabled) {
      enqueueAiBackfill({ now, limit: 25 });
      wakePoller();
    }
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
    db.transaction(() => {
      db.prepare('DELETE FROM provider_configs').run();
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
      ).run();
    })();
    return Response.json({ success: true, cleared: true });
  }

  if (typeof providerId !== 'string' || typeof modelId !== 'string')
    return Response.json(
      { error: 'providerId and modelId required' },
      { status: 400 },
    );
  const providerIdValue = providerId.trim();
  const modelIdValue = modelId.trim();
  if (!providerIdValue || !modelIdValue)
    return Response.json(
      { error: 'providerId and modelId required' },
      { status: 400 },
    );

  if (
    (config !== undefined &&
      (typeof config !== 'object' ||
        config === null ||
        Array.isArray(config))) ||
    (customBaseUrl !== undefined && typeof customBaseUrl !== 'string')
  ) {
    return Response.json(
      { error: 'Invalid AI configuration' },
      { status: 400 },
    );
  }

  const db = getDb();
  const existingRows = db
    .prepare(
      'SELECT id, model_id, custom_base_url, api_key_encrypted, api_key_nonce FROM provider_configs WHERE provider_id = ? ORDER BY enabled DESC, updated_at DESC, id DESC',
    )
    .all(providerIdValue) as Array<{
    id: string;
    model_id: string;
    custom_base_url: string | null;
    api_key_encrypted: string | null;
    api_key_nonce: string | null;
  }>;
  const existing =
    existingRows.find((row) =>
      hasProviderCredentials(row.api_key_encrypted, row.api_key_nonce),
    ) ?? existingRows[0];

  let validatedBaseUrl: string | null =
    customBaseUrl === undefined ? (existing?.custom_base_url ?? null) : null;
  if (typeof customBaseUrl === 'string' && customBaseUrl.trim()) {
    let parsedCustomUrl: URL;
    try {
      parsedCustomUrl = new URL(customBaseUrl.trim());
    } catch {
      return Response.json(
        { error: 'Custom base URL must be a valid HTTPS or loopback URL' },
        { status: 400 },
      );
    }

    if (
      parsedCustomUrl.username ||
      parsedCustomUrl.password ||
      parsedCustomUrl.search ||
      parsedCustomUrl.hash ||
      (parsedCustomUrl.protocol !== 'https:' &&
        !isLoopbackHttpHost(parsedCustomUrl))
    ) {
      return Response.json(
        {
          error:
            'Custom base URL must use HTTPS (or http://localhost / http://127.0.0.1) without query strings or fragments',
        },
        { status: 400 },
      );
    }

    if (isLoopbackHttpHost(parsedCustomUrl)) {
      validatedBaseUrl = parsedCustomUrl.href.replace(/\/+$/, '');
    } else {
      try {
        validatedBaseUrl = (
          await assertPublicNetworkUrl(parsedCustomUrl.href)
        ).href.replace(/\/+$/, '');
      } catch (err) {
        if (err instanceof SafeFetchError) {
          return Response.json(
            { error: 'Custom base URL must resolve to a public HTTPS host' },
            { status: 400 },
          );
        }
        throw err;
      }
    }
  }

  let provider;
  let catalogUnavailable = false;
  try {
    provider = await getProvider(providerIdValue);
  } catch {
    provider = undefined;
    catalogUnavailable = true;
  }

  const isCustomModel = Boolean(validatedBaseUrl);
  const canUseWithoutCatalogProvider = Boolean(
    isCustomModel || (catalogUnavailable && existing),
  );
  const isModelValid =
    isCustomModel || (catalogUnavailable && !provider && Boolean(existing))
      ? isValidCustomModelId(modelIdValue)
      : Boolean(
          provider &&
          (provider.models.some((model) => model.id === modelIdValue) ||
            (existing &&
              !existing.custom_base_url &&
              existing.model_id === modelIdValue &&
              isValidCustomModelId(modelIdValue))),
        );

  if ((!provider && !canUseWithoutCatalogProvider) || !isModelValid) {
    return Response.json(
      {
        error:
          isCustomModel || (catalogUnavailable && Boolean(existing))
            ? 'Enter a valid model ID for the selected provider.'
            : 'Select a supported text chat model and provider.',
      },
      { status: 400 },
    );
  }

  const safeConfig = Object.fromEntries(
    Object.entries((config || {}) as Record<string, unknown>)
      .filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      )
      .map(([key, value]) => [key, String(value).trim()]),
  );

  const existingCredentials = decryptProviderCredentials(
    existing?.api_key_encrypted,
    existing?.api_key_nonce,
  );
  const credentialsToStore = mergeProviderCredentials(
    existingCredentials,
    safeConfig,
  );
  if (Object.keys(credentialsToStore).length === 0) {
    return Response.json(
      {
        error: 'Enter a provider credential before saving this configuration.',
      },
      { status: 400 },
    );
  }

  let encrypted: string | undefined;
  let nonce: string | undefined;
  if (Object.keys(safeConfig).length > 0 || !existing) {
    const result = encrypt(JSON.stringify(credentialsToStore));
    encrypted = result.encrypted;
    nonce = result.nonce;
  }

  db.transaction(() => {
    if (existing) {
      if (encrypted && nonce) {
        db.prepare(
          'UPDATE provider_configs SET model_id = ?, api_key_encrypted = ?, api_key_nonce = ?, custom_base_url = ?, updated_at = ? WHERE id = ?',
        ).run(
          modelIdValue,
          encrypted,
          nonce,
          validatedBaseUrl,
          Date.now(),
          existing.id,
        );
      } else {
        db.prepare(
          'UPDATE provider_configs SET model_id = ?, custom_base_url = ?, updated_at = ? WHERE id = ?',
        ).run(modelIdValue, validatedBaseUrl, Date.now(), existing.id);
      }
    } else {
      const id = crypto.randomUUID();
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        id,
        providerIdValue,
        modelIdValue,
        encrypted || '',
        nonce || '',
        validatedBaseUrl,
        Date.now(),
        Date.now(),
      );
    }

    const insertedRow = db
      .prepare(
        'SELECT id FROM provider_configs WHERE provider_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
      )
      .get(providerIdValue) as { id: string } | undefined;
    const activeId = existing?.id ?? insertedRow?.id;
    db.prepare('UPDATE provider_configs SET enabled = 0').run();
    if (activeId) {
      db.prepare(
        'DELETE FROM provider_configs WHERE provider_id = ? AND id != ?',
      ).run(providerIdValue, activeId);
      db.prepare('UPDATE provider_configs SET enabled = 1 WHERE id = ?').run(
        activeId,
      );
    }

    db.prepare(
      "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
    ).run();
  })();

  enqueueAiBackfill({ limit: 25 });
  wakePoller();

  return Response.json({ success: true });
};

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const configRows = db
    .prepare(
      'SELECT id, provider_id, model_id, custom_base_url, enabled, api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1 ORDER BY updated_at DESC, id DESC LIMIT 1',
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
  const configs = configRows.map((config) => ({
    id: config.id,
    provider_id: config.provider_id,
    model_id: config.model_id,
    custom_base_url: config.custom_base_url,
    enabled: config.enabled,
    has_api_key: hasProviderCredentials(
      config.api_key_encrypted,
      config.api_key_nonce,
    ),
    model_available: false,
  }));
  const activeProvider = configs[0]
    ? await getProvider(configs[0].provider_id).catch(() => undefined)
    : undefined;
  const activeModelAvailable = Boolean(
    configs[0] &&
    (activeProvider || configs[0].custom_base_url) &&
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
         AND (am.analysis_status IS NULL OR am.analysis_status IN ('failed', 'skipped'))`,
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
      `SELECT am.article_id, a.title, f.title AS feed_title,
              am.analysis_status, am.analysis_error, am.processed_at
       FROM article_ai_metadata am
       JOIN articles a ON a.id = am.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE am.analysis_status IN ('failed', 'skipped')
         AND COALESCE(am.analysis_error, '') != ''
       ORDER BY COALESCE(am.processed_at, am.created_at) DESC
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
    aiEnabled: setting?.value !== 'false',
    aiConfigured: configs.some(
      (config) => config.has_api_key && config.model_available,
    ),
    analysisCounts,
    aiJobCounts,
    oldestQueuedJobAt:
      typeof oldestQueuedRow?.oldest === 'number' &&
      Number.isFinite(oldestQueuedRow.oldest)
        ? oldestQueuedRow.oldest
        : null,
    aiCooldownUntil: cooldownUntil > now ? cooldownUntil : null,
    recentFailures: recentFailures.map((item) => ({
      ...item,
      title: String(item.title || 'Untitled article').slice(0, 180),
      feed_title: String(item.feed_title || 'Unknown feed').slice(0, 100),
      analysis_error: String(item.analysis_error || '').slice(0, 500),
    })),
  });
};
