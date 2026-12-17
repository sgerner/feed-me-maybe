import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { getAiConfigRevision } from './config-revision.ts';
import {
  canAnalyzeExistingArticle,
  hasPreferenceModelAutoHide,
  settlePendingAiMetadataAsSkipped,
} from './eligibility.ts';
import {
  hashNormalizedPromptInput,
  hashNormalizedRankingInput,
  hashPromptEquivalenceInput,
  isSnapshotCompatibleWithScopeAndRevision,
  readPersistedPromptSnapshotForRow,
  readVerifiedPromptSnapshot,
  recordPromptSnapshot,
  recordReadyRefreshFailureWatermark,
  serializePromptSnapshotModelScope,
} from './prompt-snapshots.ts';
import * as aiRuntime from './runtime.ts';
import {
  getConfiguredAiClient,
  getConfiguredAiModelScope,
  isAiProcessingConfigured,
} from './runtime.ts';
import { broadcast } from '#lib/server/realtime.ts';
import type { ArticleScore } from './types.ts';
import {
  areNormalizedPromptInputsEqual,
  hasArticleAnalysisText,
  normalizeArticleAnalysisText,
  normalizeArticlePromptInput,
  normalizeArticleRankingInput,
  type NormalizedArticleAnalysisText,
  type NormalizedArticlePromptInput,
} from './prompts.ts';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { withScoreMutationContext } from '#lib/server/score-history.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { isRankingProviderConfigured } from './jev.ts';
import {
  attachAiAttemptRequestIdentity,
  type AiAttemptRequestIdentity,
} from './provider-error.ts';
import { redactBoundedSecrets } from './redact.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

type AiArticleRunObserver = {
  entered: boolean;
  committed: boolean;
};

const aiArticleRunObserverStorage =
  new AsyncLocalStorage<AiArticleRunObserver>();

export async function observeAiArticleRun<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; entered: boolean; committed: boolean }> {
  const observer: AiArticleRunObserver = { entered: false, committed: false };
  const value = await aiArticleRunObserverStorage.run(observer, fn);
  return {
    value,
    entered: observer.entered,
    committed: observer.committed,
  };
}

type AiAttemptIdentityObserver = (identity: AiAttemptRequestIdentity) => void;

const aiAttemptIdentityObserverStorage =
  new AsyncLocalStorage<AiAttemptIdentityObserver>();

export async function observeAiAttemptRequestIdentity<T>(
  onIdentity: AiAttemptIdentityObserver,
  fn: () => Promise<T>,
): Promise<T> {
  return aiAttemptIdentityObserverStorage.run(onIdentity, fn);
}

type ArticleAnalysisRow = {
  feed_id: string;
  guid: string | null;
  title: string;
  url: string;
  summary: string | null;
  content: string | null;
  author: string | null;
  categories: string | null;
  published_at: number | string | Date | null;
  updated_at: number | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  body_origin: string | null;
  feed_enabled: number | null;
};

type CachedAiMetadataRow = {
  candidate_article_id: string;
  feed_id: string;
  guid: string | null;
  article_title: string | null;
  article_author: string | null;
  article_categories: string | null;
  article_summary: string | null;
  article_content: string | null;
  meta_id: string;
  meta_created_at: number;
  summary: string | null;
  topics: string | null;
  entities: string | null;
  content_type: string | null;
  ai_relevance_score: number | null;
  novelty_score: number | null;
  quality_score: number | null;
  likely_user_interest: string | null;
  signals: string | null;
  explanation: string | null;
  provider_id?: string | null;
  model_id?: string | null;
  custom_base_url?: string | null;
  cached_processed_at?: number | null;
  cached_created_at?: number | null;
};

export type AiCacheModelScope = {
  providerId?: string | null;
  modelId?: string | null;
  customBaseUrl?: string | null;
};

export type ProcessArticleTelemetry = {
  model?: string;
  usage?: Record<string, number>;
  cached?: boolean;
};

function coerceTimestamp(value: number | string | Date | null): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getAgeBucket(value: number | string | Date | null): string {
  const timestamp = coerceTimestamp(value);
  if (!timestamp) return '';
  const ageDays = Math.max(0, (Date.now() - timestamp) / DAY_MS);
  if (ageDays < 1) return 'today';
  if (ageDays < 7) return 'this_week';
  if (ageDays < 30) return 'this_month';
  if (ageDays < 180) return 'this_year';
  return 'older';
}

function clampScore(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(1, parsed));
}

function truncateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactBoundedSecrets(message.trimStart(), 2000);
  return (
    redacted.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Unknown AI error'
  );
}

function markAnalysisFailed(
  articleId: string,
  status: 'failed' | 'skipped',
  message: string,
  scope?: AiCacheModelScope,
  options?: { settleReadyMismatch?: boolean; preserveReady?: boolean },
): void {
  const db = getDb();
  const now = Date.now();
  const safeMessage =
    status === 'failed'
      ? truncateError(message)
      : redactBoundedSecrets(message.trimStart(), 2000)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500);
  const { hasMetadataScopeColumns } = getReusableCacheSchemaCapabilities();
  const { providerId, modelId, customBaseUrl } =
    normalizeCacheModelScope(scope);
  const existing = db
    .prepare(
      'SELECT id, analysis_status FROM article_ai_metadata WHERE article_id = ?',
    )
    .get(articleId) as
    { id: string; analysis_status: string | null } | undefined;

  if (existing) {
    if (existing.analysis_status === 'ready') {
      if (options?.preserveReady) {
        return;
      }
      if (status === 'skipped' || options?.settleReadyMismatch) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = '',
               processed_at = MAX(
                 COALESCE(processed_at, 0),
                 ?,
                 COALESCE((SELECT updated_at FROM articles WHERE id = ?), ?)
               )
           WHERE article_id = ?
             AND analysis_status = 'ready'`,
        ).run(now, articleId, now, articleId);
      } else {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = ?,
               processed_at = NULL
           WHERE article_id = ?
             AND analysis_status = 'ready'`,
        ).run(safeMessage, articleId);
        recordReadyRefreshFailureWatermark(db, articleId, now);
      }
      return;
    }
    if (hasMetadataScopeColumns) {
      db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = ?, analysis_error = ?,
             provider_id = ?, model_id = ?, custom_base_url = ?,
             processed_at = ?
         WHERE article_id = ?`,
      ).run(
        status,
        safeMessage,
        providerId,
        modelId,
        customBaseUrl,
        now,
        articleId,
      );
    } else {
      db.prepare(
        'UPDATE article_ai_metadata SET analysis_status = ?, analysis_error = ?, processed_at = ? WHERE article_id = ?',
      ).run(status, safeMessage, now, articleId);
    }
  } else if (hasMetadataScopeColumns) {
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      crypto.randomUUID(),
      articleId,
      providerId,
      modelId,
      customBaseUrl,
      status,
      safeMessage,
      now,
      now,
    );
  } else {
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(crypto.randomUUID(), articleId, status, safeMessage, now, now);
  }
}

function hasMeaningfulAnalysis(
  analysis: Record<string, any> | null | undefined,
): boolean {
  if (!analysis) return false;
  return Boolean(stripHtml(String(analysis.summary || '')).trim());
}

function parseCachedStringArray(raw: string | null | undefined): string[] {
  return parseJsonTextArray(raw);
}

function hasConflictingSameFeedGuid(
  article: Pick<ArticleAnalysisRow, 'feed_id' | 'guid'>,
  candidate: Pick<CachedAiMetadataRow, 'feed_id' | 'guid'>,
): boolean {
  if (article.feed_id !== candidate.feed_id) return false;
  const articleGuid = (article.guid || '').trim();
  const candidateGuid = (candidate.guid || '').trim();
  return Boolean(articleGuid && candidateGuid && articleGuid !== candidateGuid);
}

function isEquivalentAnalysisText(
  left: NormalizedArticleAnalysisText,
  right: NormalizedArticleAnalysisText,
): boolean {
  return (
    left.title === right.title &&
    left.summary === right.summary &&
    left.content === right.content
  );
}

function shouldIgnoreMidflightSummaryChurn(
  started: Pick<ArticleAnalysisRow, 'summary' | 'content' | 'body_origin'>,
  current: Pick<ArticleAnalysisRow, 'summary' | 'content' | 'body_origin'>,
): boolean {
  const prevSummaryPlain = stripHtml(started.summary || '');
  const nextSummaryPlain = stripHtml(current.summary || '');
  if (prevSummaryPlain === nextSummaryPlain) return false;

  const prevContentPlain = stripHtml(started.content || '');
  const nextContentPlain = stripHtml(current.content || '');
  if (!prevContentPlain || !nextContentPlain) return false;

  const contentMutated = prevContentPlain !== nextContentPlain;
  const hasFullBody =
    current.body_origin === 'full' ||
    current.body_origin === 'crawled' ||
    started.body_origin === 'full' ||
    started.body_origin === 'crawled' ||
    prevContentPlain !== prevSummaryPlain ||
    (!contentMutated &&
      (nextSummaryPlain.includes('Top comments:') ||
        nextSummaryPlain.startsWith(prevContentPlain)));

  return (
    hasFullBody && (!contentMutated || nextContentPlain !== nextSummaryPlain)
  );
}

function toReusableScore(
  cached: Pick<
    CachedAiMetadataRow,
    | 'summary'
    | 'topics'
    | 'entities'
    | 'content_type'
    | 'ai_relevance_score'
    | 'novelty_score'
    | 'quality_score'
    | 'likely_user_interest'
    | 'signals'
    | 'explanation'
  >,
): Partial<ArticleScore> {
  return {
    summary: cached.summary || '',
    topics: parseCachedStringArray(cached.topics),
    entities: parseCachedStringArray(cached.entities),
    contentType: cached.content_type || '',
    relevanceScore: clampScore(cached.ai_relevance_score),
    noveltyScore: clampScore(cached.novelty_score),
    qualityScore: clampScore(cached.quality_score),
    likelyUserInterest: cached.likely_user_interest || '',
    signals: parseCachedStringArray(cached.signals),
    explanation: cached.explanation || '',
  };
}

type ReusableAnalysisMatch = {
  analysis: Partial<ArticleScore>;
  selfReused: boolean;
  prevSelfStatus?: string | null;
  prevRankingHash?: string;
};

const REUSABLE_CANDIDATE_COLUMNS = `
  a.id AS candidate_article_id,
  a.feed_id, a.guid,
  a.title AS article_title,
  a.author AS article_author,
  a.categories AS article_categories,
  a.summary AS article_summary,
  a.content AS article_content,
  am.id AS meta_id,
  am.created_at AS meta_created_at,
  am.processed_at AS cached_processed_at,
  am.created_at AS cached_created_at,
  am.summary, am.topics, am.entities, am.content_type,
  am.ai_relevance_score, am.novelty_score, am.quality_score,
  am.likely_user_interest, am.signals, am.explanation
`;

type ReusableCacheSchemaCapabilities = {
  schemaVersion: number;
  hasUrlIndex: boolean;
  hasNormalizedTitleIndex: boolean;
  hasBodyOriginCol: boolean;
  hasMetadataScopeColumns: boolean;
};

const schemaCapabilitiesCache = new WeakMap<
  Database.Database,
  ReusableCacheSchemaCapabilities
>();

function getReusableCacheSchemaCapabilities(): Omit<
  ReusableCacheSchemaCapabilities,
  'schemaVersion'
> {
  try {
    const db = getDb();
    const schemaVersion = Number(
      db.pragma('schema_version', { simple: true }) ?? 0,
    );
    const cached = schemaCapabilitiesCache.get(db);
    if (cached && cached.schemaVersion === schemaVersion) {
      return cached;
    }

    const articleIndexes = db.pragma('index_list(articles)') as Array<{
      name?: string;
    }>;
    const indexNames = new Set(
      articleIndexes.map((idx) => String(idx.name ?? '')),
    );
    const articleCols = db.pragma('table_xinfo(articles)') as Array<{
      name?: string;
    }>;
    const hasNormalizedTitleCol = articleCols.some(
      (col) => col.name === 'normalized_title',
    );
    const hasBodyOriginCol = articleCols.some(
      (col) => col.name === 'body_origin',
    );
    const metaCols = db.pragma('table_info(article_ai_metadata)') as Array<{
      name?: string;
    }>;
    const metaColNames = new Set(metaCols.map((col) => String(col.name ?? '')));

    const resolved: ReusableCacheSchemaCapabilities = {
      schemaVersion,
      hasUrlIndex: indexNames.has('idx_articles_url'),
      hasNormalizedTitleIndex:
        hasNormalizedTitleCol &&
        indexNames.has('idx_articles_normalized_title'),
      hasBodyOriginCol,
      hasMetadataScopeColumns:
        metaColNames.has('provider_id') &&
        metaColNames.has('model_id') &&
        metaColNames.has('custom_base_url'),
    };
    schemaCapabilitiesCache.set(db, resolved);
    return resolved;
  } catch {
    return {
      hasUrlIndex: false,
      hasNormalizedTitleIndex: false,
      hasBodyOriginCol: false,
      hasMetadataScopeColumns: false,
    };
  }
}

function normalizeCacheModelScope(scope?: AiCacheModelScope): {
  providerId: string;
  modelId: string;
  customBaseUrl: string;
} {
  return {
    providerId: (scope?.providerId ?? '').trim(),
    modelId: (scope?.modelId ?? '').trim(),
    customBaseUrl: (scope?.customBaseUrl ?? '').trim().replace(/\/+$/, ''),
  };
}

export function buildReusableAnalysisQuery(
  articleId: string,
  article: Pick<ArticleAnalysisRow, 'url' | 'title' | 'content'>,
  scope?: AiCacheModelScope,
): { sql: string; params: string[] } {
  const strippedTitle = stripHtml(article.title || '');
  const strippedContent = stripHtml(article.content || '');
  const hasContentMatch = strippedContent.length > 100;
  const articleUrl = (article.url || '').trim();
  const hasUrlMatch = articleUrl.length > 0;

  if (!hasUrlMatch && !hasContentMatch) {
    return { sql: '', params: [] };
  }

  const caps = getReusableCacheSchemaCapabilities();
  const candidateScopeColumns = caps.hasMetadataScopeColumns
    ? ',\n  am.provider_id, am.model_id, am.custom_base_url'
    : '';
  const normalizedScope = normalizeCacheModelScope(scope);
  const hasConcreteScope = Boolean(
    normalizedScope.providerId ||
    normalizedScope.modelId ||
    normalizedScope.customBaseUrl,
  );
  const includeScopeColumns = caps.hasMetadataScopeColumns && scope != null;
  const scopeParams = includeScopeColumns
    ? [
        normalizedScope.providerId,
        normalizedScope.modelId,
        normalizedScope.customBaseUrl,
      ]
    : [];
  const scopeClause = includeScopeColumns
    ? hasConcreteScope
      ? `
          AND (
            (
              am.provider_id = ?
              AND am.model_id = ?
              AND am.custom_base_url = ?
            )
            OR (
              am.provider_id = ''
              AND am.model_id = ''
              AND am.custom_base_url = ''
            )
          )`
      : `
          AND am.provider_id = ?
          AND am.model_id = ?
          AND am.custom_base_url = ?`
    : '';

  const buildUrlBranch = () => {
    const fromClause = caps.hasUrlIndex
      ? 'FROM articles a CROSS JOIN article_ai_metadata am ON am.article_id = a.id'
      : 'FROM article_ai_metadata am JOIN articles a ON a.id = am.article_id';
    return {
      sql: `
        SELECT ${REUSABLE_CANDIDATE_COLUMNS}${candidateScopeColumns}
        ${fromClause}
        WHERE a.url = ?
          AND a.id != ?
          AND am.analysis_status = 'ready'
          AND am.processed_at IS NOT NULL${scopeClause}
      `,
      params: [articleUrl, articleId, ...scopeParams],
    };
  };

  const buildTitleBranch = () => {
    const fromClause = caps.hasNormalizedTitleIndex
      ? 'FROM articles a CROSS JOIN article_ai_metadata am ON am.article_id = a.id'
      : 'FROM article_ai_metadata am JOIN articles a ON a.id = am.article_id';
    const titlePredicate = caps.hasNormalizedTitleIndex
      ? 'a.normalized_title = LOWER(SUBSTR(?, 1, 239))'
      : 'LOWER(SUBSTR(strip_html(a.title), 1, 239)) = LOWER(SUBSTR(?, 1, 239))';
    return {
      sql: `
        SELECT ${REUSABLE_CANDIDATE_COLUMNS}${candidateScopeColumns}
        ${fromClause}
        WHERE ${titlePredicate}
          AND a.id != ?
          AND am.analysis_status = 'ready'
          AND am.processed_at IS NOT NULL${scopeClause}
      `,
      params: [strippedTitle, articleId, ...scopeParams],
    };
  };

  if (hasUrlMatch && !hasContentMatch) {
    const branch = buildUrlBranch();
    return {
      sql: `
        ${branch.sql}
        ORDER BY am.processed_at DESC, am.created_at DESC
      `,
      params: branch.params,
    };
  }

  if (!hasUrlMatch && hasContentMatch) {
    const branch = buildTitleBranch();
    return {
      sql: `
        ${branch.sql}
        ORDER BY am.processed_at DESC, am.created_at DESC
      `,
      params: branch.params,
    };
  }

  const urlBranch = buildUrlBranch();
  const titleBranch = buildTitleBranch();
  return {
    sql: `
      ${urlBranch.sql}
      UNION ALL
      ${titleBranch.sql}
      ORDER BY cached_processed_at DESC, cached_created_at DESC
    `,
    params: [...urlBranch.params, ...titleBranch.params],
  };
}

function findReusableAnalysis(
  articleId: string,
  article: ArticleAnalysisRow,
  currentPromptInput: NormalizedArticlePromptInput,
  startedRevision: number,
  modelScope: AiCacheModelScope,
): ReusableAnalysisMatch | null {
  const db = getDb();
  const caps = getReusableCacheSchemaCapabilities();
  const normalizedScope = normalizeCacheModelScope(modelScope);
  const currentScopeKey = serializePromptSnapshotModelScope(modelScope);
  const selfScopeColumns = caps.hasMetadataScopeColumns
    ? ', am.provider_id, am.model_id, am.custom_base_url'
    : '';

  const selfCached = db
    .prepare(
      `
        SELECT am.id, am.created_at, am.analysis_status, am.summary, am.topics,
               am.entities, am.content_type, am.ai_relevance_score, am.novelty_score,
               am.quality_score, am.likely_user_interest, am.signals, am.explanation${selfScopeColumns}
        FROM article_ai_metadata am
        WHERE am.article_id = ?
      `,
    )
    .get(articleId) as
    | (Pick<
        CachedAiMetadataRow,
        | 'summary'
        | 'topics'
        | 'entities'
        | 'content_type'
        | 'ai_relevance_score'
        | 'novelty_score'
        | 'quality_score'
        | 'likely_user_interest'
        | 'signals'
        | 'explanation'
      > & {
        id: string;
        created_at: number;
        analysis_status: string | null;
        provider_id?: string | null;
        model_id?: string | null;
        custom_base_url?: string | null;
      })
    | undefined;

  const selfRowScope = selfCached
    ? normalizeCacheModelScope({
        providerId: selfCached.provider_id,
        modelId: selfCached.model_id,
        customBaseUrl: selfCached.custom_base_url,
      })
    : null;
  const selfRowHasScopeMismatch = Boolean(
    selfRowScope &&
    (selfRowScope.providerId ||
      selfRowScope.modelId ||
      selfRowScope.customBaseUrl) &&
    (selfRowScope.providerId !== normalizedScope.providerId ||
      selfRowScope.modelId !== normalizedScope.modelId ||
      selfRowScope.customBaseUrl !== normalizedScope.customBaseUrl),
  );

  if (
    selfCached &&
    !selfRowHasScopeMismatch &&
    (selfCached.analysis_status === 'ready' ||
      selfCached.analysis_status === 'pending')
  ) {
    const verifiedSnapshot = readVerifiedPromptSnapshot(db, articleId, {
      metadataId: selfCached.id,
      createdAt: selfCached.created_at,
      revision: startedRevision,
      modelScope,
      allowSameScopeAcrossRevisions: selfCached.analysis_status === 'ready',
    });
    if (
      verifiedSnapshot &&
      verifiedSnapshot.promptHash ===
        hashNormalizedPromptInput(currentPromptInput)
    ) {
      const selfReusable = toReusableScore(selfCached);
      if (hasMeaningfulAnalysis(selfReusable)) {
        return {
          analysis: selfReusable,
          selfReused: true,
          prevSelfStatus: selfCached.analysis_status,
          prevRankingHash: verifiedSnapshot.rankingHash,
        };
      }
    }
  }

  const query = buildReusableAnalysisQuery(articleId, article, modelScope);
  if (!query.sql) return null;

  const targetText = normalizeArticleAnalysisText(article);
  const candidates = db
    .prepare(query.sql)
    .all(...query.params) as CachedAiMetadataRow[];
  const seenCandidateIds = new Set<string>();

  for (const cached of candidates) {
    if (seenCandidateIds.has(cached.candidate_article_id)) continue;
    seenCandidateIds.add(cached.candidate_article_id);
    if (hasConflictingSameFeedGuid(article, cached)) continue;
    const candidateSnapshot = readPersistedPromptSnapshotForRow(
      db,
      cached.candidate_article_id,
      {
        metadataId: cached.meta_id,
        createdAt: cached.meta_created_at,
      },
    );
    if (!candidateSnapshot) {
      if (startedRevision > 0 || currentScopeKey.length > 0) {
        const candidateScope = caps.hasMetadataScopeColumns
          ? normalizeCacheModelScope({
              providerId: cached.provider_id,
              modelId: cached.model_id,
              customBaseUrl: cached.custom_base_url,
            })
          : null;
        const candidateScopeKey = candidateScope
          ? serializePromptSnapshotModelScope(candidateScope)
          : '';
        if (
          !candidateScope ||
          !candidateScope.providerId ||
          !candidateScope.modelId ||
          currentScopeKey.length === 0 ||
          candidateScopeKey !== currentScopeKey
        ) {
          continue;
        }
      }
    } else if (
      !isSnapshotCompatibleWithScopeAndRevision(candidateSnapshot, {
        revision: startedRevision,
        modelScope,
        allowSameScopeAcrossRevisions: true,
      }) ||
      candidateSnapshot.p !==
        hashPromptEquivalenceInput({
          title: cached.article_title,
          author: cached.article_author,
          categories: cached.article_categories,
          summary: cached.article_summary,
          content: cached.article_content,
        })
    ) {
      continue;
    }
    const candidateText = normalizeArticleAnalysisText({
      title: cached.article_title,
      summary: cached.article_summary,
      content: cached.article_content,
    });
    if (!isEquivalentAnalysisText(targetText, candidateText)) continue;

    const reusable = toReusableScore(cached);
    if (hasMeaningfulAnalysis(reusable)) {
      return { analysis: reusable, selfReused: false };
    }
  }

  return null;
}

export async function processArticle(
  articleId: string,
  options: {
    interactive?: boolean;
    manual?: boolean;
    isManual?: () => boolean;
    force?: boolean;
    isFinalAttempt?: boolean;
    signal?: AbortSignal;
    onRequestIdentity?: (identity: AiAttemptRequestIdentity) => void;
  } = {},
): Promise<ProcessArticleTelemetry | void> {
  const observer = aiArticleRunObserverStorage.getStore();
  if (observer) observer.entered = true;
  if (options.signal?.aborted) return;
  const db = getDb();
  const isManual = () =>
    options.manual === true || options.isManual?.() === true;
  const force = options.force === true;
  const isFinalAttempt = options.isFinalAttempt ?? true;
  const isConfigured = () =>
    isManual() &&
    'isManualAiConfigured' in aiRuntime &&
    typeof aiRuntime.isManualAiConfigured === 'function'
      ? aiRuntime.isManualAiConfigured(db)
      : isAiProcessingConfigured();
  const readModelScope = () =>
    isManual() &&
    'getManualAiModelScope' in aiRuntime &&
    typeof aiRuntime.getManualAiModelScope === 'function'
      ? aiRuntime.getManualAiModelScope(db)
      : typeof getConfiguredAiModelScope === 'function'
        ? getConfiguredAiModelScope(db)
        : undefined;
  const readClient = () =>
    isManual() &&
    'getManualAiClient' in aiRuntime &&
    typeof aiRuntime.getManualAiClient === 'function'
      ? aiRuntime.getManualAiClient()
      : getConfiguredAiClient();

  if (!isConfigured()) return;
  const startedRevision = getAiConfigRevision(db);
  const startedModelScope = normalizeCacheModelScope(readModelScope());
  const startedModelScopeKey =
    serializePromptSnapshotModelScope(startedModelScope);

  const { hasBodyOriginCol } = getReusableCacheSchemaCapabilities();
  const selectArticle = db.prepare(
    `
    SELECT a.feed_id, a.guid, a.title, a.url, a.summary, a.content, a.author,
           a.categories, a.published_at, a.updated_at, a.read, a.saved, a.hidden, a.rejected,
           a.thumbs_down, a.cleared_at, ${hasBodyOriginCol ? 'a.body_origin' : 'NULL AS body_origin'},
           f.enabled AS feed_enabled
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.id = ?
  `,
  );
  const article = selectArticle.get(articleId) as
    ArticleAnalysisRow | undefined;
  if (!article) {
    return;
  }
  if (
    !isManual() &&
    !canAnalyzeExistingArticle(articleId, {
      interactive: options.interactive,
      db,
    })
  ) {
    settlePendingAiMetadataAsSkipped(articleId, Date.now(), db);
    return;
  }
  if (!hasArticleAnalysisText(article.summary, article.content)) {
    markAnalysisFailed(
      articleId,
      'skipped',
      'Article does not contain readable text',
      startedModelScope,
    );
    return;
  }

  const publishedAge = getAgeBucket(article.published_at);
  const parsedCategories = parseJsonTextArray(article.categories);
  const currentPromptInput = normalizeArticlePromptInput({
    title: article.title,
    author: article.author,
    publishedAge,
    categories: parsedCategories,
    summary: article.summary,
    content: article.content,
  });
  const startedPromptHash = hashNormalizedPromptInput(currentPromptInput);
  const doesAttemptMatchCurrentRefresh = (): boolean => {
    if (!isConfigured() || getAiConfigRevision(db) !== startedRevision) {
      return false;
    }
    const liveModelScopeKey =
      serializePromptSnapshotModelScope(readModelScope());
    if (liveModelScopeKey !== startedModelScopeKey) {
      return false;
    }
    const current = selectArticle.get(articleId) as
      ArticleAnalysisRow | undefined;
    if (!current) {
      return false;
    }
    return (
      hashPromptEquivalenceInput({
        title: current.title,
        author: current.author,
        categories: current.categories,
        summary: current.summary,
        content: current.content,
      }) === startedPromptHash
    );
  };

  let analysis: Partial<ArticleScore>;
  let model: string | undefined;
  let usage: Record<string, number> | undefined;
  let cached = false;
  let selfReused = false;
  let prevSelfStatus: string | null | undefined;
  let prevRankingHash: string | undefined;
  let requestIdentity: AiAttemptRequestIdentity | null = null;

  const reusableMatch = force
    ? null
    : findReusableAnalysis(
        articleId,
        article,
        currentPromptInput,
        startedRevision,
        startedModelScope,
      );
  if (reusableMatch && hasMeaningfulAnalysis(reusableMatch.analysis)) {
    analysis = reusableMatch.analysis;
    cached = true;
    selfReused = reusableMatch.selfReused;
    prevSelfStatus = reusableMatch.prevSelfStatus;
    prevRankingHash = reusableMatch.prevRankingHash;
  } else {
    try {
      const client = await readClient();
      if (!client) {
        if (!isConfigured() || getAiConfigRevision(db) !== startedRevision) {
          return;
        }
        markAnalysisFailed(
          articleId,
          'skipped',
          'AI provider configuration is incomplete',
          startedModelScope,
          { preserveReady: force },
        );
        return;
      }
      const preCallModelScopeKey =
        serializePromptSnapshotModelScope(readModelScope());
      if (
        options.signal?.aborted ||
        getAiConfigRevision(db) !== startedRevision ||
        preCallModelScopeKey !== startedModelScopeKey
      ) {
        return;
      }
      const input = {
        title: article.title,
        summary: article.summary || '',
        content: article.content || '',
        author: article.author || '',
        publishedAge,
        categories: parsedCategories,
      };
      requestIdentity = {
        articleId,
        promptHash: startedPromptHash,
        modelScope: startedModelScopeKey,
        configRevision: startedRevision,
      };
      options.onRequestIdentity?.(requestIdentity);
      aiAttemptIdentityObserverStorage.getStore()?.(requestIdentity);
      if (
        'analyzeArticleWithMeta' in client &&
        typeof client.analyzeArticleWithMeta === 'function'
      ) {
        const result = options.signal
          ? await client.analyzeArticleWithMeta(input, {
              signal: options.signal,
            })
          : await client.analyzeArticleWithMeta(input);
        analysis = result.analysis;
        model = result.model;
        usage = result.usage;
      } else {
        analysis = options.signal
          ? await client.analyzeArticle(input, { signal: options.signal })
          : await client.analyzeArticle(input);
      }
    } catch (error) {
      if (options.signal?.aborted) {
        return;
      }
      if (!isConfigured() || getAiConfigRevision(db) !== startedRevision) {
        return;
      }
      const message = truncateError(error);
      if (requestIdentity !== null && doesAttemptMatchCurrentRefresh()) {
        markAnalysisFailed(articleId, 'failed', message, startedModelScope, {
          preserveReady: force,
        });
      }
      const wrapped = new Error(
        `AI analysis failed for ${articleId}: ${message}`,
        {
          cause: error,
        },
      );
      throw requestIdentity
        ? attachAiAttemptRequestIdentity(wrapped, requestIdentity)
        : wrapped;
    }
  }

  if (options.signal?.aborted) {
    return;
  }

  if (!hasMeaningfulAnalysis(analysis)) {
    if (!isConfigured() || getAiConfigRevision(db) !== startedRevision) {
      return;
    }
    const message = 'AI provider returned no usable article analysis';
    if (requestIdentity !== null && doesAttemptMatchCurrentRefresh()) {
      markAnalysisFailed(articleId, 'failed', message, startedModelScope, {
        preserveReady: force,
      });
    }
    const emptyError = new Error(
      `AI analysis failed for ${articleId}: ${message}`,
    );
    throw requestIdentity
      ? attachAiAttemptRequestIdentity(emptyError, requestIdentity)
      : emptyError;
  }

  const now = Date.now();
  const topicsJson = JSON.stringify(analysis.topics || []);
  const entitiesJson = JSON.stringify(analysis.entities || []);
  const signalsJson = JSON.stringify(analysis.signals || []);
  const contentType = String(analysis.contentType || '');
  const aiSummary = String(analysis.summary || '');
  const aiRelevanceScore = clampScore(analysis.relevanceScore);
  const noveltyScore = clampScore(analysis.noveltyScore);
  const qualityScore = clampScore(analysis.qualityScore);
  const likelyInterest = String(analysis.likelyUserInterest || '');
  const explanation = String(analysis.explanation || '');
  const mismatchMessage =
    'Article content changed while AI analysis was running';

  const commitOutcome = db
    .transaction((): 'committed' | 'aborted' | 'prompt_changed' => {
      if (
        options.signal?.aborted ||
        !isConfigured() ||
        getAiConfigRevision(db) !== startedRevision ||
        serializePromptSnapshotModelScope(readModelScope()) !==
          startedModelScopeKey
      ) {
        return 'aborted';
      }
      const current = selectArticle.get(articleId) as
        ArticleAnalysisRow | undefined;
      if (!current) return 'aborted';
      if (!isManual()) {
        const allowMidflightReadCommit =
          Boolean(options.interactive) ||
          !current.hidden ||
          Boolean(current.saved) ||
          !hasPreferenceModelAutoHide(articleId, db);
        if (
          !allowMidflightReadCommit ||
          !canAnalyzeExistingArticle(articleId, {
            interactive: true,
            db,
          })
        ) {
          settlePendingAiMetadataAsSkipped(articleId, now, db);
          return 'aborted';
        }
      }
      const ignoreSummaryChurn = shouldIgnoreMidflightSummaryChurn(
        article,
        current,
      );
      const liveCategories = parseJsonTextArray(current.categories);
      const livePromptInput = normalizeArticlePromptInput({
        title: current.title,
        author: current.author,
        publishedAge,
        categories: liveCategories,
        summary: current.summary,
        content: current.content,
      });
      const comparisonPromptInput = ignoreSummaryChurn
        ? normalizeArticlePromptInput({
            title: current.title,
            author: current.author,
            publishedAge,
            categories: liveCategories,
            summary: article.summary,
            content: current.content,
          })
        : livePromptInput;
      if (
        !areNormalizedPromptInputsEqual(
          currentPromptInput,
          comparisonPromptInput,
        )
      ) {
        markAnalysisFailed(
          articleId,
          'failed',
          mismatchMessage,
          startedModelScope,
          { settleReadyMismatch: isFinalAttempt },
        );
        return 'prompt_changed';
      }
      const nextRankingInput = normalizeArticleRankingInput({
        title: current.title,
        author: current.author,
        categories: liveCategories,
        summary: current.summary,
        aiSummary,
        content: current.content,
      });
      const { hasMetadataScopeColumns } = getReusableCacheSchemaCapabilities();
      const existing = db
        .prepare(
          'SELECT id, created_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(articleId) as { id: string; created_at: number } | undefined;
      let metadataId: string;
      let metadataCreatedAt: number;
      if (existing) {
        metadataId = existing.id;
        metadataCreatedAt = existing.created_at;
        if (selfReused && prevSelfStatus === 'ready') {
          if (hasMetadataScopeColumns) {
            db.prepare(
              `
              UPDATE article_ai_metadata
              SET summary = ?, topics = ?, entities = ?, content_type = ?,
                  ai_relevance_score = ?, novelty_score = ?, quality_score = ?, likely_user_interest = ?,
                  signals = ?, explanation = ?,
                  provider_id = ?, model_id = ?, custom_base_url = ?,
                  analysis_status = 'ready', analysis_error = '',
                  processed_at = COALESCE(processed_at, ?)
              WHERE article_id = ?
            `,
            ).run(
              aiSummary,
              topicsJson,
              entitiesJson,
              contentType,
              aiRelevanceScore,
              noveltyScore,
              qualityScore,
              likelyInterest,
              signalsJson,
              explanation,
              startedModelScope.providerId,
              startedModelScope.modelId,
              startedModelScope.customBaseUrl,
              now,
              articleId,
            );
          } else {
            db.prepare(
              `
              UPDATE article_ai_metadata
              SET summary = ?, topics = ?, entities = ?, content_type = ?,
                  ai_relevance_score = ?, novelty_score = ?, quality_score = ?, likely_user_interest = ?,
                  signals = ?, explanation = ?, analysis_status = 'ready', analysis_error = '',
                  processed_at = COALESCE(processed_at, ?)
              WHERE article_id = ?
            `,
            ).run(
              aiSummary,
              topicsJson,
              entitiesJson,
              contentType,
              aiRelevanceScore,
              noveltyScore,
              qualityScore,
              likelyInterest,
              signalsJson,
              explanation,
              now,
              articleId,
            );
          }
        } else if (hasMetadataScopeColumns) {
          db.prepare(
            `
            UPDATE article_ai_metadata
            SET summary = ?, topics = ?, entities = ?, content_type = ?,
                ai_relevance_score = ?, novelty_score = ?, quality_score = ?, likely_user_interest = ?,
                signals = ?, explanation = ?,
                provider_id = ?, model_id = ?, custom_base_url = ?,
                analysis_status = 'ready', analysis_error = '', processed_at = ?
            WHERE article_id = ?
          `,
          ).run(
            aiSummary,
            topicsJson,
            entitiesJson,
            contentType,
            aiRelevanceScore,
            noveltyScore,
            qualityScore,
            likelyInterest,
            signalsJson,
            explanation,
            startedModelScope.providerId,
            startedModelScope.modelId,
            startedModelScope.customBaseUrl,
            now,
            articleId,
          );
        } else {
          db.prepare(
            `
            UPDATE article_ai_metadata
            SET summary = ?, topics = ?, entities = ?, content_type = ?,
                ai_relevance_score = ?, novelty_score = ?, quality_score = ?, likely_user_interest = ?,
                signals = ?, explanation = ?, analysis_status = 'ready', analysis_error = '', processed_at = ?
            WHERE article_id = ?
          `,
          ).run(
            aiSummary,
            topicsJson,
            entitiesJson,
            contentType,
            aiRelevanceScore,
            noveltyScore,
            qualityScore,
            likelyInterest,
            signalsJson,
            explanation,
            now,
            articleId,
          );
        }
      } else {
        metadataId = crypto.randomUUID();
        metadataCreatedAt = now;
        if (hasMetadataScopeColumns) {
          db.prepare(
            `
            INSERT INTO article_ai_metadata (
              id, article_id, summary, topics, entities, content_type,
              ai_relevance_score, novelty_score, quality_score, likely_user_interest,
              signals, explanation, provider_id, model_id, custom_base_url,
              processed_at, created_at, analysis_status, analysis_error
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', '')
          `,
          ).run(
            metadataId,
            articleId,
            aiSummary,
            topicsJson,
            entitiesJson,
            contentType,
            aiRelevanceScore,
            noveltyScore,
            qualityScore,
            likelyInterest,
            signalsJson,
            explanation,
            startedModelScope.providerId,
            startedModelScope.modelId,
            startedModelScope.customBaseUrl,
            now,
            metadataCreatedAt,
          );
        } else {
          db.prepare(
            `
            INSERT INTO article_ai_metadata (
              id, article_id, summary, topics, entities, content_type,
              ai_relevance_score, novelty_score, quality_score, likely_user_interest,
              signals, explanation, processed_at, created_at, analysis_status, analysis_error
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', '')
          `,
          ).run(
            metadataId,
            articleId,
            aiSummary,
            topicsJson,
            entitiesJson,
            contentType,
            aiRelevanceScore,
            noveltyScore,
            qualityScore,
            likelyInterest,
            signalsJson,
            explanation,
            now,
            metadataCreatedAt,
          );
        }
      }

      const rankingUnchangedOnSelfReuse = Boolean(
        selfReused &&
        prevRankingHash !== undefined &&
        prevRankingHash === hashNormalizedRankingInput(nextRankingInput),
      );
      recordPromptSnapshot(
        db,
        articleId,
        {
          metadataId,
          createdAt: metadataCreatedAt,
          revision: startedRevision,
          promptInput: livePromptInput,
          rankingInput: nextRankingInput,
          modelScope: startedModelScope,
          verifiedArticleUpdatedAt: current.updated_at,
        },
        now,
      );

      const readerState = db
        .prepare(
          'SELECT read, saved, hidden, rejected, thumbs_up, thumbs_down, jev_score FROM articles WHERE id = ?',
        )
        .get(articleId) as {
        read: number;
        saved: number;
        hidden: number;
        rejected: number;
        thumbs_up: number;
        thumbs_down: number;
        jev_score: number | null;
      };
      const visible =
        !readerState.hidden &&
        !readerState.rejected &&
        !readerState.thumbs_down;
      const keepExistingSelfJevScore =
        rankingUnchangedOnSelfReuse && readerState.jev_score != null;
      const refreshRanking =
        visible &&
        !readerState.read &&
        !keepExistingSelfJevScore &&
        isRankingProviderConfigured();
      if (refreshRanking) {
        db.prepare(
          "UPDATE articles SET jev_score = NULL, jev_processed_at = NULL, jev_error = '' WHERE id = ?",
        ).run(articleId);
      }

      withScoreMutationContext({ db, reason: 'background' }, () => {
        if (
          visible &&
          !readerState.read &&
          !readerState.saved &&
          !readerState.thumbs_up
        ) {
          applyPreferenceModelToArticle(articleId);
        } else {
          updateHeuristicScore(articleId);
        }
      });

      if (
        refreshRanking &&
        db
          .prepare('SELECT 1 FROM articles WHERE id = ? AND hidden = 0')
          .get(articleId)
      ) {
        // Commit the refresh intent with enrichment even if the Jev job
        // queue is full. The worker will submit it when capacity returns.
        markArticleForRankingRefresh(articleId);
      }
      return 'committed';
    })
    .immediate();

  if (commitOutcome === 'prompt_changed') {
    const mismatchError = new Error(
      `AI analysis failed for ${articleId}: ${mismatchMessage}`,
    );
    throw requestIdentity
      ? attachAiAttemptRequestIdentity(mismatchError, requestIdentity)
      : mismatchError;
  }
  if (commitOutcome !== 'committed') return;
  if (observer) observer.committed = true;
  if (aiSummary.trim().length > 0) {
    broadcast('article_updated', {
      articleId,
      feedId: article.feed_id,
      status: 'unchanged',
      upgraded: false,
      aiSummary,
    });
  }
  if (cached || model || usage) {
    return {
      ...(cached ? { cached: true } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
    };
  }
}
