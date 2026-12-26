import type { RequestHandler } from './$types';
import { UNREADABLE_AI_CREDENTIALS_ERROR } from '#lib/server/ai/credentials.ts';
import {
  isAbortError,
  runCoordinatedAiArticle,
  type AiArticleFlightOutcome,
} from '#lib/server/ai/flight-coordinator.ts';
import {
  observeAiArticleRun,
  processArticle,
} from '#lib/server/ai/processor.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import {
  extractProviderHttpError,
  isPermanentAiError,
  MAX_RETRY_DELAY_MS,
} from '#lib/server/ai/provider-error.ts';
import { redactBoundedSecrets } from '#lib/server/ai/redact.ts';
import {
  getAiConfigRevision,
  isManualAiConfigured,
  isManualAiCredentialsUnreadable,
} from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import { readReaderVisibleAiSummary } from '#lib/server/feed/article-crawl.ts';
import {
  AI_PROCESS_JOB_TYPE,
  getProviderCooldown,
  setProviderCooldown,
} from '#lib/server/feed/job-queue.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

type SummarizeFlightResult =
  | {
      ok: true;
      ai_summary: string;
      cached?: boolean;
      model?: string;
      usage?: Record<string, number>;
    }
  | {
      ok: false;
      status: number;
      error: string;
      retryable?: boolean;
      retryAt?: number;
    };

function sanitizeSummarizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const stripped = raw.replace(/^AI analysis failed for [^:]+:\s*/i, '');
  const redacted = redactBoundedSecrets(stripped.trimStart(), 2000)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return redacted || 'Failed to generate AI summary.';
}

async function runSummarizeFlight(
  articleId: string,
  force: boolean,
  signal?: AbortSignal,
): Promise<SummarizeFlightResult> {
  const db = getDb();
  const requestStartedRevision = getAiConfigRevision(db);
  let observed: AiArticleFlightOutcome;

  try {
    observed = await runCoordinatedAiArticle({
      articleId,
      force,
      revision: requestStartedRevision,
      kind: 'manual',
      signal,
      run: async ({ signal: flightSignal, onRequestIdentity }) => {
        const flightStartedRevision = getAiConfigRevision(db);
        const runResult = await observeAiArticleRun(() =>
          processArticle(articleId, {
            interactive: true,
            manual: true,
            force,
            signal: flightSignal,
            onRequestIdentity,
          }),
        );
        return {
          telemetry: runResult.value,
          entered: runResult.entered,
          committed: runResult.committed,
          startedRevision: flightStartedRevision,
        };
      },
    });
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      return {
        ok: false,
        status: 499,
        error: 'Summarization request was cancelled.',
        retryable: true,
      };
    }

    const providerError = extractProviderHttpError(error);
    const failedAt = Date.now();
    let retryAt: number | undefined;

    if (
      providerError &&
      ([400, 401, 402, 403, 404, 429].includes(providerError.status) ||
        providerError.activateCooldown) &&
      getAiConfigRevision(db) === requestStartedRevision
    ) {
      retryAt = Math.min(
        Math.max(failedAt + 60_000, providerError.retryAt ?? 0),
        failedAt + MAX_RETRY_DELAY_MS,
      );
      setProviderCooldown(AI_PROCESS_JOB_TYPE, retryAt, failedAt);
    }

    const message = sanitizeSummarizeError(error);
    const status =
      providerError?.status === 429
        ? 429
        : providerError?.status === 503 && providerError.activateCooldown
          ? 503
          : providerError && [401, 402, 403].includes(providerError.status)
            ? 502
            : 502;
    const retryable = !isPermanentAiError(error);

    return {
      ok: false,
      status,
      error: message,
      retryable,
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
  }

  if (signal?.aborted || observed.aborted) {
    return {
      ok: false,
      status: 499,
      error: 'Summarization request was cancelled.',
      retryable: true,
    };
  }

  const currentRevision = getAiConfigRevision(db);
  if (
    currentRevision !== observed.startedRevision ||
    currentRevision !== requestStartedRevision
  ) {
    return {
      ok: false,
      status: 409,
      error: 'AI provider configuration changed while summarizing. Try again.',
      retryable: true,
    };
  }

  if (observed.entered && !observed.committed) {
    const metaRow = db
      .prepare(
        'SELECT analysis_status, analysis_error FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(articleId) as
      | { analysis_status: string | null; analysis_error: string | null }
      | undefined;
    const rawError =
      metaRow?.analysis_status !== 'ready'
        ? metaRow?.analysis_error?.trim() || ''
        : '';
    const safeError = rawError
      ? redactBoundedSecrets(rawError, 2000)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500)
      : 'AI provider did not return a summary for this article.';

    return {
      ok: false,
      status: metaRow?.analysis_status === 'skipped' ? 422 : 502,
      error: safeError,
      retryable: metaRow?.analysis_status !== 'skipped',
    };
  }

  const telemetry = observed.telemetry;
  const aiSummary = readReaderVisibleAiSummary(articleId, db);
  if (aiSummary) {
    return {
      ok: true,
      ai_summary: aiSummary,
      ...(telemetry?.cached ? { cached: true } : {}),
      ...(telemetry?.model ? { model: telemetry.model } : {}),
      ...(telemetry?.usage ? { usage: telemetry.usage } : {}),
    };
  }

  const metaRow = db
    .prepare(
      'SELECT analysis_status, analysis_error FROM article_ai_metadata WHERE article_id = ?',
    )
    .get(articleId) as
    | { analysis_status: string | null; analysis_error: string | null }
    | undefined;

  const rawError = metaRow?.analysis_error?.trim() || '';
  const safeError = rawError
    ? redactBoundedSecrets(rawError, 2000)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 500)
    : 'AI provider did not return a summary for this article.';

  return {
    ok: false,
    status: metaRow?.analysis_status === 'skipped' ? 422 : 502,
    error: safeError,
    retryable: metaRow?.analysis_status !== 'skipped',
  };
}

export const POST: RequestHandler = async ({
  locals,
  params,
  request,
  url,
}) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let force =
    url?.searchParams.get('force') === '1' ||
    url?.searchParams.get('force') === 'true';
  if (request) {
    const contentLength = request.headers.get('content-length');
    const contentType = request.headers.get('content-type') || '';
    if (
      (contentLength && contentLength !== '0') ||
      contentType.includes('application/json')
    ) {
      const body = await readJsonObject(request);
      if (body && body.force !== undefined) {
        if (typeof body.force !== 'boolean') {
          return Response.json(
            { error: 'force must be a boolean' },
            { status: 400 },
          );
        }
        if (body.force) force = true;
      }
    }
  }

  const db = getDb();
  const article = db
    .prepare('SELECT id, summary, content FROM articles WHERE id = ?')
    .get(params.id) as
    { id: string; summary: string | null; content: string | null } | undefined;
  if (!article) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  if (!hasArticleAnalysisText(article.summary, article.content)) {
    return Response.json(
      { error: 'Article does not contain readable text to summarize.' },
      { status: 422 },
    );
  }

  if (isManualAiCredentialsUnreadable(db)) {
    return Response.json(
      { error: UNREADABLE_AI_CREDENTIALS_ERROR },
      { status: 409 },
    );
  }
  if (!isManualAiConfigured(db)) {
    return Response.json(
      { error: 'Configure an AI provider before summarizing.' },
      { status: 409 },
    );
  }

  const now = Date.now();
  const cooldownUntil = getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now);
  if (cooldownUntil > now) {
    return Response.json(
      {
        error:
          'AI provider is temporarily cooling down. Please try again shortly.',
        retryable: true,
        retryAt: cooldownUntil,
      },
      { status: 429 },
    );
  }

  const outcome = await runSummarizeFlight(params.id, force, request?.signal);
  if (!outcome.ok) {
    return Response.json(
      {
        error: outcome.error,
        ...(outcome.retryable !== undefined
          ? { retryable: outcome.retryable }
          : {}),
        ...(outcome.retryAt !== undefined ? { retryAt: outcome.retryAt } : {}),
      },
      { status: outcome.status },
    );
  }

  return Response.json({
    ai_summary: outcome.ai_summary,
    ...(outcome.cached ? { cached: true } : {}),
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
  });
};
