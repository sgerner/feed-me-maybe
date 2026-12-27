import type { RequestHandler } from './$types';
import { UNREADABLE_AI_CREDENTIALS_ERROR } from '#lib/server/ai/credentials.ts';
import {
  isAbortError,
  runCoordinatedAiArticle,
  type AiArticleFlightOutcome,
} from '#lib/server/ai/flight-coordinator.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import {
  extractProviderHttpError,
  isPermanentAiError,
  MAX_RETRY_DELAY_MS,
} from '#lib/server/ai/provider-error.ts';
import { redactBoundedSecrets } from '#lib/server/ai/redact.ts';
import {
  getAiConfigRevision,
  getManualAiClient,
  isManualAiConfigured,
  isManualAiCredentialsUnreadable,
} from '#lib/server/ai/runtime.ts';
import {
  computeTranslationContentHash,
  getCachedArticleTranslation,
  getPreferredReadingLanguage,
  MAX_TRANSLATION_CHUNKS,
  MAX_TRANSLATION_SOURCE_CHARS,
  resolveArticleTranslationSource,
  splitHtmlIntoTranslationChunks,
  translateArticleWithClient,
  TranslationTooLongError,
  upsertArticleTranslation,
  type ArticleTranslationPayload,
} from '#lib/server/ai/translation.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  AI_PROCESS_JOB_TYPE,
  getProviderCooldown,
  setProviderCooldown,
} from '#lib/server/feed/job-queue.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { renderContent } from '#lib/utils/format.ts';
import {
  normalizeBcp47Tag,
  resolveArticleLanguage,
} from '#lib/utils/language.ts';

type TranslateFlightResult =
  | {
      ok: true;
      translation: ArticleTranslationPayload;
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

function sanitizeTranslateError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const stripped = raw.replace(/^AI translation failed for [^:]+:\s*/i, '');
  const redacted = redactBoundedSecrets(stripped.trimStart(), 2000)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return redacted || 'Failed to translate article.';
}

async function runTranslateFlight(input: {
  articleId: string;
  title: string;
  bodyHtml: string;
  baseUrl?: string;
  sourceLang: string | null;
  targetLang: string;
  contentHash: string;
  force: boolean;
  signal?: AbortSignal;
}): Promise<TranslateFlightResult> {
  const db = getDb();
  const requestStartedRevision = getAiConfigRevision(db);
  const flightKey = `translate:${input.articleId}:${input.targetLang}:${input.contentHash}`;
  let observed: AiArticleFlightOutcome;

  try {
    observed = await runCoordinatedAiArticle({
      articleId: flightKey,
      force: input.force,
      revision: requestStartedRevision,
      kind: 'manual',
      signal: input.signal,
      run: async ({ signal: flightSignal }) => {
        const flightStartedRevision = getAiConfigRevision(db);

        if (!input.force) {
          const cached = getCachedArticleTranslation(
            input.articleId,
            input.targetLang,
            input.contentHash,
            db,
            input.baseUrl,
          );
          if (cached) {
            return {
              telemetry: {
                cached: true,
                model: cached.model || undefined,
              },
              entered: true,
              committed: true,
              startedRevision: flightStartedRevision,
            };
          }
        }

        const client = await getManualAiClient();
        if (!client) {
          throw new Error(
            'Configure an AI provider in Settings → AI (/settings/ai) before translating.',
          );
        }

        const translated = await translateArticleWithClient(client, {
          title: input.title,
          bodyHtml: input.bodyHtml,
          baseUrl: input.baseUrl,
          sourceLang: input.sourceLang,
          targetLang: input.targetLang,
          signal: flightSignal,
        });

        if (flightSignal.aborted) {
          return {
            telemetry: undefined,
            entered: true,
            committed: false,
            startedRevision: flightStartedRevision,
          };
        }

        if (getAiConfigRevision(db) !== flightStartedRevision) {
          return {
            telemetry: undefined,
            entered: true,
            committed: false,
            startedRevision: flightStartedRevision,
          };
        }

        upsertArticleTranslation(
          {
            articleId: input.articleId,
            targetLang: input.targetLang,
            contentHash: input.contentHash,
            sourceLang: translated.sourceLang,
            translatedTitle: translated.translatedTitle,
            translatedHtml: translated.translatedHtml,
            model: translated.model,
            baseUrl: input.baseUrl,
          },
          db,
        );

        return {
          telemetry: {
            cached: false,
            model: translated.model || undefined,
            usage: translated.usage,
          },
          entered: true,
          committed: true,
          startedRevision: flightStartedRevision,
        };
      },
    });
  } catch (error) {
    if (input.signal?.aborted || isAbortError(error)) {
      return {
        ok: false,
        status: 499,
        error: 'Translation request was cancelled.',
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

    const message = sanitizeTranslateError(error);
    const status =
      error instanceof TranslationTooLongError
        ? error.status
        : providerError?.status === 429
          ? 429
          : providerError?.activateCooldown
            ? 503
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

  if (input.signal?.aborted || observed.aborted) {
    return {
      ok: false,
      status: 499,
      error: 'Translation request was cancelled.',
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
      error: 'AI provider configuration changed while translating. Try again.',
      retryable: true,
    };
  }

  const stored = getCachedArticleTranslation(
    input.articleId,
    input.targetLang,
    input.contentHash,
    db,
    input.baseUrl,
  );
  if (stored) {
    const telemetry = observed.telemetry;
    return {
      ok: true,
      translation: stored,
      ...(telemetry?.cached ? { cached: true } : {}),
      ...(telemetry?.model
        ? { model: telemetry.model }
        : stored.model
          ? { model: stored.model }
          : {}),
      ...(telemetry?.usage ? { usage: telemetry.usage } : {}),
    };
  }

  return {
    ok: false,
    status: 502,
    error: 'AI provider did not return a translation for this article.',
    retryable: true,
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
  let requestedTargetLang: string | undefined;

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
      if (body && body.targetLang !== undefined) {
        if (typeof body.targetLang !== 'string') {
          return Response.json(
            { error: 'targetLang must be a valid BCP-47 language tag' },
            { status: 400 },
          );
        }
        const normalized = normalizeBcp47Tag(body.targetLang);
        if (!normalized) {
          return Response.json(
            { error: 'targetLang must be a valid BCP-47 language tag' },
            { status: 400 },
          );
        }
        requestedTargetLang = normalized;
      }
    }
  }

  const db = getDb();
  const article = db
    .prepare(
      `SELECT a.id, a.url, a.title, a.summary, a.content, a.language,
              f.language AS feed_language
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    )
    .get(params.id) as
    | {
        id: string;
        url: string | null;
        title: string | null;
        summary: string | null;
        content: string | null;
        language: string | null;
        feed_language: string | null;
      }
    | undefined;

  if (!article) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const baseUrl = article.url?.trim() || undefined;
  const { title, bodyHtml } = resolveArticleTranslationSource(article);
  if (!hasArticleAnalysisText(article.summary, article.content) && !title) {
    return Response.json(
      { error: 'Article does not contain readable text to translate.' },
      { status: 422 },
    );
  }

  const targetLang = requestedTargetLang ?? getPreferredReadingLanguage(db);
  const contentHash = computeTranslationContentHash(title, bodyHtml);

  if (!force) {
    const cached = getCachedArticleTranslation(
      article.id,
      targetLang,
      contentHash,
      db,
      baseUrl,
    );
    if (cached) {
      return Response.json({
        translation: cached,
        cached: true,
        ...(cached.model ? { model: cached.model } : {}),
      });
    }
  }

  if (bodyHtml.length > MAX_TRANSLATION_SOURCE_CHARS) {
    return Response.json(
      { error: 'Article is too long to translate.', retryable: false },
      { status: 422 },
    );
  }

  const renderedBody = renderContent(bodyHtml, baseUrl);
  if (
    renderedBody.length > MAX_TRANSLATION_SOURCE_CHARS ||
    splitHtmlIntoTranslationChunks(renderedBody).length > MAX_TRANSLATION_CHUNKS
  ) {
    return Response.json(
      { error: 'Article is too long to translate.', retryable: false },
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
      {
        error:
          'Configure an AI provider in Settings → AI (/settings/ai) before translating.',
      },
      { status: 409 },
    );
  }

  const now = Date.now();
  const cooldownUntil = getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now);
  if (cooldownUntil > now) {
    return Response.json(
      {
        error:
          'AI provider is temporarily cooling down. Review provider status in Settings → AI (/settings/ai) or try again shortly.',
        retryable: true,
        retryAt: cooldownUntil,
      },
      { status: 429 },
    );
  }

  const sourceLang = resolveArticleLanguage(
    article.language,
    article.feed_language,
  );
  const outcome = await runTranslateFlight({
    articleId: article.id,
    title,
    bodyHtml,
    baseUrl,
    sourceLang,
    targetLang,
    contentHash,
    force,
    signal: request?.signal,
  });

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
    translation: outcome.translation,
    ...(outcome.cached ? { cached: true } : {}),
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
  });
};
