import { AsyncLocalStorage } from 'node:async_hooks';
import {
  fetchSafe,
  MAX_JSON_RESPONSE_BYTES,
  readResponseText,
} from '#lib/server/network.ts';
import {
  buildInlineProviderHttpError,
  hasInlineError,
  isObjectRecord,
  readNonOkProviderHttpError,
} from './provider-error.ts';
import fs from 'node:fs';
import { buildRankingPreferenceInput } from '#lib/server/ai/preference-input.ts';
import { getDb } from '#lib/server/db/index.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { withScoreMutationContext } from '#lib/server/score-history.ts';
import {
  DECAY_HALF_LIFE_DAYS,
  resolveNetPreferences,
  type PreferenceMemoryInputRow,
} from '#lib/server/preferences.ts';
import {
  buildSafeDecisionInput,
  JEV_DECISION_QUESTIONS,
} from '#lib/server/ai/decision-input.ts';
import { redactSecrets, sanitizeOutboundUrl } from '#lib/server/ai/redact.ts';
import {
  getRankingProviderSnapshot,
  type RankingProvider,
} from '#lib/server/ranking-provider.ts';
import {
  getLatestRankingFeedbackTimestamp,
  getRankingFeedbackRevision,
  markArticleForRankingRefresh,
} from '#lib/server/ranking-freshness.ts';

const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const JEV_MODEL = 'jev-latest';
const SUBQ_ENDPOINT = 'https://api.subq.ai/v1/systemone';

function getJevEndpoint(): string {
  return (
    readPrivateEnv('TYPESAFE_API_URL')?.trim() ||
    readPrivateEnv('JEV_API_URL')?.trim() ||
    DEFAULT_JEV_ENDPOINT
  );
}
const SUBQ_MODEL = 'subq-snap-preview';
// Feedback and preference changes invalidate by signature. Expiry only picks up 45-day decay drift
// and source renames, so a short lifetime just repeats a costly rebuild.
const READER_PROFILE_CACHE_TTL_MS = 60 * 60 * 1000;
const MIN_PROFILE_STRENGTH = 0.08;

type ReaderProfileCacheEntry = {
  db: ReturnType<typeof getDb>;
  revision: number;
  signature: string;
  expiresAt: number;
  profile: Record<string, unknown>;
};

let readerProfileCache: ReaderProfileCacheEntry | null = null;

type ScoredFeedbackSnapshot = {
  db: ReturnType<typeof getDb>;
  scoredAt: number;
  revision: number;
  feedbackTimestamp: number;
};

const MAX_SCORED_SNAPSHOTS = 1000;
const scoredFeedbackSnapshots = new Map<string, ScoredFeedbackSnapshot>();

type JevRunObserver = {
  entered: boolean;
  stored: boolean;
};

const jevRunObserverStorage = new AsyncLocalStorage<JevRunObserver>();

export async function observeJevArticleRun<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; entered: boolean; stored: boolean }> {
  const observer: JevRunObserver = { entered: false, stored: false };
  const value = await jevRunObserverStorage.run(observer, fn);
  return {
    value,
    entered: observer.entered,
    stored: observer.stored,
  };
}

export function clearReaderProfileCache(): void {
  readerProfileCache = null;
  scoredFeedbackSnapshots.clear();
}

export function wasArticleScoredAtFeedbackState(
  articleId: string,
  scoredAt: number,
  revision: number,
  feedbackTimestamp: number,
  db = getDb(),
): boolean {
  const snapshot = scoredFeedbackSnapshots.get(articleId);
  if (!snapshot) return false;
  return (
    snapshot.db === db &&
    snapshot.scoredAt === scoredAt &&
    snapshot.revision >= revision &&
    snapshot.feedbackTimestamp >= feedbackTimestamp
  );
}

export function getArticleScoredFeedbackState(
  articleId: string,
  db = getDb(),
): { feedbackRevision: number; feedbackTimestamp: number } | null {
  const snapshot = scoredFeedbackSnapshots.get(articleId);
  if (!snapshot || snapshot.db !== db) return null;
  return {
    feedbackRevision: snapshot.revision,
    feedbackTimestamp: snapshot.feedbackTimestamp,
  };
}

type ArticleJevRow = {
  title: string | null;
  summary: string | null;
  content: string | null;
  content_length: number;
  author: string | null;
  categories: string | null;
  published_at: number | null;
  fetched_at: number;
  hidden: number;
  rejected: number;
  thumbs_down: number;
  feed_title: string | null;
  feed_category: string | null;
  ai_summary: string | null;
  ai_analysis_status: string | null;
  ai_processed_at: number | null;
  ai_topics: string | null;
  ai_entities: string | null;
  ai_content_type: string | null;
  ai_signals: string | null;
};

function compactText(value: unknown, limit: number): string {
  return stripHtml(String(value || ''))
    .slice(0, limit)
    .trim();
}

function readApiKey(provider: RankingProvider): string {
  const direct =
    provider === 'jev'
      ? readPrivateEnv('TYPESAFE_API_KEY')?.trim() ||
        readPrivateEnv('JEV_API_KEY')?.trim() ||
        ''
      : readPrivateEnv('SUBQ_API_KEY')?.trim() || '';
  if (direct) return direct;

  const paths = (
    provider === 'jev'
      ? [
          readPrivateEnv('TYPESAFE_API_KEY_FILE')?.trim(),
          readPrivateEnv('JEV_API_KEY_FILE')?.trim(),
          '/run/secrets/typesafe_api_key',
          '/run/secrets/jev_api_key',
        ]
      : [
          readPrivateEnv('SUBQ_API_KEY_FILE')?.trim(),
          '/run/secrets/subq_api_key',
        ]
  ).filter((value): value is string => Boolean(value));

  for (const filePath of paths) {
    try {
      const value = fs.readFileSync(filePath, 'utf8').trim();
      if (value) return value;
    } catch {
      // The secret is optional in local development.
    }
  }
  return '';
}

export function isJevConfigured(): boolean {
  return Boolean(readApiKey('jev'));
}

export function isSubqConfigured(): boolean {
  return Boolean(readApiKey('subq'));
}

export function isRankingProviderConfigured(
  provider = getRankingProviderSnapshot().provider,
): boolean {
  return Boolean(readApiKey(provider));
}

type SourceCounts = { source: string; positive: number; negative: number };

function rankSources(rows: SourceCounts[]) {
  // Combine feeds that the provider cannot distinguish after URL redaction and clipping.
  const sources = new Map<string, SourceCounts>();
  let totalPositive = 0;
  let totalNegative = 0;
  for (const row of rows) {
    const source = compactText(sanitizeOutboundUrl(row.source), 100);
    if (!source) continue;
    const counts = sources.get(source) ?? { source, positive: 0, negative: 0 };
    counts.positive += row.positive;
    counts.negative += row.negative;
    sources.set(source, counts);
    totalPositive += row.positive;
    totalNegative += row.negative;
  }

  // Match rank_sources in export-decision-cohort.py. Rank by the gap from the reader's
  // positive rate, shrunk toward zero (half weight at four distinct decisions). The
  // cross product omits a common denominator and keeps exact ties at zero. With only
  // one polarity in the entire history, retain unambiguous sources by support.
  const ranked: Array<{
    source: string;
    interactions: number;
    preferred: boolean;
    strength: number;
  }> = [];
  for (const { source, positive, negative } of sources.values()) {
    const gap =
      totalPositive && totalNegative
        ? positive * totalNegative - negative * totalPositive
        : positive - negative;
    // Don't call a mostly liked feed avoided merely because the reader likes others more.
    if (gap * (positive - negative) <= 0) continue;
    ranked.push({
      source,
      interactions: Math.max(positive, negative),
      preferred: gap > 0,
      strength: Math.abs(gap) / (positive + negative + 4),
    });
  }
  ranked.sort(
    (a, b) =>
      b.strength - a.strength ||
      b.interactions - a.interactions ||
      (a.source < b.source ? -1 : a.source > b.source ? 1 : 0),
  );
  const top = (preferred: boolean) =>
    ranked
      .filter((row) => row.preferred === preferred)
      .slice(0, 5)
      .map(({ source, interactions }) => ({ source, interactions }));
  return { preferred_sources: top(true), avoided_sources: top(false) };
}

function getReaderProfile(): Record<string, unknown> {
  const db = getDb();
  const now = Date.now();
  const revision = getRankingFeedbackRevision();
  const notResetMeta = (column: string) =>
    `COALESCE(json_extract(CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END, '$.training_reset_at'), 0) = 0`;
  const notAutoMeta = (column: string) =>
    `COALESCE(json_extract(CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END, '$.auto'), 0) = 0`;
  const stats = db
    .prepare(
      `SELECT
         ui.interaction_count,
         ui.interaction_max_rowid,
         ui.undone_count,
         ui.undone_max_at,
         ui.undone_sum_at,
         pm.pref_count,
         pm.pref_last_reinforced
       FROM (
         SELECT
           COUNT(*) AS interaction_count,
           COALESCE(MAX(rowid), 0) AS interaction_max_rowid,
           COALESCE(SUM(CASE WHEN undone_at != 0 THEN 1 ELSE 0 END), 0) AS undone_count,
           COALESCE(MAX(CASE WHEN undone_at != 0 THEN undone_at ELSE 0 END), 0) AS undone_max_at,
           COALESCE(SUM(CASE WHEN undone_at != 0 THEN undone_at ELSE 0 END), 0) AS undone_sum_at
         FROM (
           SELECT
             rowid,
             CAST(
               COALESCE(
                 json_extract(
                   CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
                   '$.undone_at'
                 ),
                 0
               ) AS INTEGER
             ) AS undone_at
           FROM user_interactions
           WHERE timestamp <= ?
             AND ${notResetMeta('metadata')}
             AND ${notAutoMeta('metadata')}
         )
       ) ui,
       (
         SELECT
           COUNT(*) AS pref_count,
           COALESCE(MAX(last_reinforced), 0) AS pref_last_reinforced
         FROM user_preference_memory
         WHERE evidence_count > 0
       ) pm`,
    )
    .get(now) as {
    interaction_count: number;
    interaction_max_rowid: number;
    undone_count: number;
    undone_max_at: number;
    undone_sum_at: number;
    pref_count: number;
    pref_last_reinforced: number;
  };
  const signature = `${stats.interaction_count}:${stats.interaction_max_rowid}:${stats.undone_count}:${stats.undone_max_at}:${stats.undone_sum_at}:${stats.pref_count}:${stats.pref_last_reinforced}`;

  if (
    readerProfileCache &&
    readerProfileCache.db === db &&
    readerProfileCache.revision === revision &&
    readerProfileCache.signature === signature &&
    now < readerProfileCache.expiresAt
  ) {
    return readerProfileCache.profile;
  }

  // A net strength never exceeds the decayed strengths summed over its (type, label), so only load
  // rows for features that can reach the cutoff, skipping tens of thousands of faded ones.
  // compactText cuts labels at 120 characters, which can merge several stored labels into one
  // feature, so long labels are always loaded. Labels are normalized when written, so markup or
  // spacing variants are not expected.
  const rows = db
    .prepare(
      `
        WITH strong AS MATERIALIZED (
          SELECT type, label
          FROM user_preference_memory
          WHERE evidence_count > 0
          GROUP BY type, label
          HAVING SUM(
            MIN(1.0, MAX(0.0, strength))
              * pow(0.5, MAX(0, ? - last_reinforced) / ?)
          ) >= ?
            OR length(label) >= 100
        )
        SELECT m.type, m.label, m.polarity, m.strength, m.raw_mass, m.evidence_count,
               m.last_reinforced
        FROM strong
        CROSS JOIN user_preference_memory m ON m.type = strong.type AND m.label = strong.label
        WHERE m.evidence_count > 0
        -- rowid keeps equally strong features in a stable order, newest row first.
        ORDER BY m.last_reinforced DESC, m.rowid DESC
      `,
    )
    .all(
      now,
      DECAY_HALF_LIFE_DAYS * 24 * 60 * 60 * 1000,
      // Slightly below the cutoff so floating point rounding cannot drop a borderline feature.
      MIN_PROFILE_STRENGTH - 0.001,
    ) as PreferenceMemoryInputRow[];

  const preferences = resolveNetPreferences(rows, {
    now,
    decayMissingFromEpoch: true,
    normalizeKey: (row) => {
      const type = compactText(row.type, 40);
      const label = compactText(row.label, 120);
      return type && label ? { type, label } : null;
    },
  }).filter((item) => item.strength >= MIN_PROFILE_STRENGTH);

  const formatPreference = (item: (typeof preferences)[number]) => ({
    type: item.type,
    value: item.label,
    strength: Number(Math.min(1, item.strength).toFixed(3)),
    evidence_count: item.evidenceCount,
  });

  const positivePreferences = preferences
    .filter((item) => item.polarity === 'positive')
    .sort((a, b) => b.strength - a.strength)
    .slice(0, 14)
    .map(formatPreference);
  const negativePreferences = preferences
    .filter((item) => item.polarity === 'negative')
    .sort((a, b) => b.strength - a.strength)
    .slice(0, 14)
    .map(formatPreference);

  // One decision per acted-on story. A manual hide/reject overrides an open,
  // read or save. Conflicting explicit votes contribute to neither side.
  const sourceRows = db
    .prepare(
      `
        WITH source_decisions AS (
          SELECT ui.article_id,
                 MAX(ui.interaction_type IN ('thumbs_down', 'hide')) AS negative,
                 MAX(ui.interaction_type IN ('thumbs_up', 'boost')) AS endorsed
          FROM user_interactions ui
          WHERE ui.interaction_type IN (
            'open', 'read', 'thumbs_up', 'boost', 'save', 'thumbs_down', 'hide'
          )
            AND ui.timestamp <= ?
            AND ${notResetMeta('ui.metadata')}
            AND ${notAutoMeta('ui.metadata')}
            AND COALESCE(json_extract(
              CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'
            ), 0) = 0
          GROUP BY ui.article_id
        )
        SELECT COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS source,
               COUNT(*) FILTER (WHERE NOT d.negative AND COALESCE(a.thumbs_down, 0) = 0
                                AND COALESCE(a.rejected, 0) = 0) AS positive,
               COUNT(*) FILTER (WHERE d.negative AND NOT d.endorsed
                                AND COALESCE(a.thumbs_up, 0) = 0) AS negative
        FROM source_decisions d
        JOIN articles a ON a.id = d.article_id
        JOIN feeds f ON f.id = a.feed_id
        GROUP BY f.id
      `,
    )
    .all(now) as SourceCounts[];

  const profile = {
    positive_preferences: positivePreferences,
    negative_preferences: negativePreferences,
    ...rankSources(sourceRows),
  };

  readerProfileCache = {
    db,
    revision,
    signature,
    expiresAt: now + READER_PROFILE_CACHE_TTL_MS,
    profile,
  };
  return profile;
}

function getArticle(articleId: string): ArticleJevRow | undefined {
  return getDb()
    .prepare(
      `
        SELECT a.title, a.summary, a.content, length(a.content) AS content_length,
               a.author, a.categories,
               a.published_at, a.fetched_at,
               COALESCE(a.hidden, 0) AS hidden,
               COALESCE(a.rejected, 0) AS rejected,
               COALESCE(a.thumbs_down, 0) AS thumbs_down,
               COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title, f.category AS feed_category,
               am.summary AS ai_summary, am.analysis_status AS ai_analysis_status,
               am.processed_at AS ai_processed_at, am.topics AS ai_topics,
               am.entities AS ai_entities, am.content_type AS ai_content_type,
               am.signals AS ai_signals
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
          AND f.enabled = 1
          AND a.cleared_at IS NULL
          AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
      `,
    )
    .get(articleId) as ArticleJevRow | undefined;
}

function buildState(article: ArticleJevRow): Record<string, unknown> {
  const hasReadyAnalysis = article.ai_analysis_status === 'ready';
  const publishedAt = Number(article.published_at || article.fetched_at || 0);
  const ageHours = publishedAt
    ? Math.max(0, (Date.now() - publishedAt) / (60 * 60 * 1000))
    : null;
  const categories = parseJsonTextArray(article.categories, 8)
    .map((item) => compactText(item, 120))
    .filter(Boolean);
  const topics = hasReadyAnalysis
    ? parseJsonTextArray(article.ai_topics, 8)
    : [];
  const entities = hasReadyAnalysis
    ? parseJsonTextArray(article.ai_entities, 8)
    : [];
  const signals = hasReadyAnalysis
    ? parseJsonTextArray(article.ai_signals, 8)
    : [];
  const compactedAiSummary = hasReadyAnalysis
    ? compactText(article.ai_summary, 1400)
    : '';

  return buildRankingPreferenceInput(
    buildSafeDecisionInput({
      reader_profile: getReaderProfile(),
      candidate: {
        title: compactText(article.title, 240),
        author: compactText(article.author, 120),
        source: compactText(sanitizeOutboundUrl(article.feed_title || ''), 120),
        source_category: compactText(article.feed_category, 80),
        summary: compactedAiSummary || compactText(article.summary, 1400),
        content_excerpt: compactText(article.content, 2200),
        categories,
        topics,
        entities,
        content_type: hasReadyAnalysis
          ? compactText(article.ai_content_type, 50)
          : '',
        signals,
        age_hours: ageHours == null ? null : Number(ageHours.toFixed(1)),
      },
    }),
  );
}

function truncateError(
  error: unknown,
  extraSecrets: Array<string | null | undefined> = [],
): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactSecrets(message, extraSecrets);
  return (
    redacted.replace(/\s+/g, ' ').trim().slice(0, 500) ||
    'Unknown ranking error'
  );
}

type RankingScoreResult = {
  score: number;
  model: string;
  usage?: Record<string, unknown>;
  feedbackRevision?: number;
  feedbackTimestamp?: number;
};

async function requestRankingScore(
  provider: RankingProvider,
  state: Record<string, unknown>,
  apiKey: string,
): Promise<RankingScoreResult> {
  const endpoint = provider === 'jev' ? getJevEndpoint() : SUBQ_ENDPOINT;
  const model = provider === 'jev' ? JEV_MODEL : SUBQ_MODEL;
  const providerName = provider === 'jev' ? 'TypeSafe' : 'SubQ';
  const providerLabel = `${providerName} API`;
  const { response } = await fetchSafe(
    endpoint,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        state,
        model,
        questions: { would_open: JEV_DECISION_QUESTIONS.would_open },
      }),
      signal: AbortSignal.timeout(20_000),
    },
    { maxRedirects: 0, maxBytes: MAX_JSON_RESPONSE_BYTES },
  );

  if (!response.ok) {
    throw await readNonOkProviderHttpError(response, {
      providerLabel,
      extraSecrets: [apiKey],
    });
  }

  const rawBody = await readResponseText(response, MAX_JSON_RESPONSE_BYTES);
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    const detail = redactSecrets(rawBody.replace(/\s+/g, ' ').trim(), [
      apiKey,
    ]).slice(0, 300);
    throw new Error(
      `${providerLabel} returned invalid JSON response${detail ? `: ${detail}` : ''}`,
    );
  }
  if (!isObjectRecord(parsedBody)) {
    throw new Error(`${providerLabel} returned invalid response envelope`);
  }

  const data = parsedBody as {
    model?: unknown;
    usage?: unknown;
    error?: unknown;
    errors?: unknown[];
    answers?: unknown;
  };
  const topLevelError = hasInlineError(data.error)
    ? data.error
    : Array.isArray(data.errors) &&
        data.errors.length > 0 &&
        hasInlineError(data.errors[0])
      ? data.errors[0]
      : undefined;
  if (topLevelError !== undefined) {
    throw buildInlineProviderHttpError(topLevelError, response.headers, {
      providerLabel,
      extraSecrets: [apiKey],
      fallbackStatus: 502,
    });
  }

  const answers = isObjectRecord(data.answers) ? data.answers : undefined;
  const wouldOpen =
    answers && isObjectRecord(answers.would_open)
      ? answers.would_open
      : undefined;
  if (hasInlineError(wouldOpen?.error)) {
    throw buildInlineProviderHttpError(wouldOpen?.error, response.headers, {
      providerLabel,
      extraSecrets: [apiKey],
      fallbackStatus: 422,
    });
  }

  const rawScore = wouldOpen?.noul;
  if (
    typeof rawScore !== 'number' ||
    !Number.isFinite(rawScore) ||
    rawScore < 0 ||
    rawScore > 1
  ) {
    throw new Error(`${providerName} API returned no usable would_open score`);
  }
  return {
    score: rawScore,
    model: typeof data.model === 'string' && data.model ? data.model : model,
    ...(data.usage &&
    typeof data.usage === 'object' &&
    !Array.isArray(data.usage)
      ? { usage: data.usage as Record<string, unknown> }
      : {}),
  };
}

/**
 * Score one article with the selected ranking provider. The legacy Jev name is
 * retained because persisted worker jobs and callers use it as a stable API.
 */
async function scoreArticleWithJevInternal(
  articleId: string,
): Promise<RankingScoreResult | null> {
  const observer = jevRunObserverStorage.getStore();
  if (observer) observer.entered = true;

  const providerSnapshot = getRankingProviderSnapshot();
  const apiKey = readApiKey(providerSnapshot.provider);
  if (!apiKey) return null;

  const article = getArticle(articleId);
  if (!article) return null;

  const db = getDb();
  const profileRevision = getRankingFeedbackRevision();
  const profileFeedbackTimestamp = getLatestRankingFeedbackTimestamp(db) ?? 0;
  const readAnalysisVersion = db
    .prepare(
      'SELECT processed_at FROM article_ai_metadata WHERE article_id = ?',
    )
    .pluck();
  const readArticleSnapshot = db.prepare(
    `SELECT a.title, a.summary, a.content, a.author, a.categories,
            length(a.content) AS content_length, a.cleared_at,
            COALESCE(a.hidden, 0) AS hidden,
            COALESCE(a.rejected, 0) AS rejected,
            COALESCE(a.thumbs_down, 0) AS thumbs_down,
            f.enabled AS feed_enabled
     FROM articles a
     JOIN feeds f ON f.id = a.feed_id
     WHERE a.id = ?`,
  );
  const analysisChanged = () =>
    (readAnalysisVersion.get(articleId) ?? null) !== article.ai_processed_at;
  const articleSnapshotChanged = () => {
    const current = readArticleSnapshot.get(articleId) as
      | {
          title: string | null;
          summary: string | null;
          content: string | null;
          author: string | null;
          categories: string | null;
          content_length: number | null;
          cleared_at: number | null;
          hidden: number | null;
          rejected: number | null;
          thumbs_down: number | null;
          feed_enabled: number | null;
        }
      | undefined;
    if (!current || !current.feed_enabled || current.cleared_at != null)
      return true;
    return (
      Boolean(current.hidden) !== Boolean(article.hidden) ||
      Boolean(current.rejected) !== Boolean(article.rejected) ||
      Boolean(current.thumbs_down) !== Boolean(article.thumbs_down) ||
      (current.title ?? null) !== (article.title ?? null) ||
      (current.summary ?? null) !== (article.summary ?? null) ||
      (current.content ?? null) !== (article.content ?? null) ||
      (current.author ?? null) !== (article.author ?? null) ||
      (current.categories ?? null) !== (article.categories ?? null) ||
      Number(current.content_length ?? 0) !==
        Number(article.content_length ?? 0)
    );
  };

  try {
    const outcome = await requestRankingScore(
      providerSnapshot.provider,
      buildState(article),
      apiKey,
    );
    const stored = db
      .transaction(() => {
        const currentRevision = getRankingFeedbackRevision();
        const currentProvider = getRankingProviderSnapshot();
        if (
          analysisChanged() ||
          articleSnapshotChanged() ||
          currentRevision !== profileRevision ||
          currentProvider.provider !== providerSnapshot.provider ||
          currentProvider.revision !== providerSnapshot.revision
        ) {
          markArticleForRankingRefresh(articleId, currentRevision);
          return false;
        }
        const now = Date.now();
        const result = db
          .prepare(
            `
              UPDATE articles
              SET jev_score = ?, jev_processed_at = ?, jev_error = '',
                  ranking_refreshed_at = ?
              WHERE id = ?
            `,
          )
          .run(outcome.score, now, now, articleId);
        if (result.changes === 0) return false;
        // A current-profile result can satisfy any older pending request for
        // this article, including a marker left by capacity or cooldown.
        db.prepare(
          'DELETE FROM ranking_refresh_queue WHERE article_id = ? AND requested_revision <= ?',
        ).run(articleId, profileRevision);
        withScoreMutationContext({ db, reason: 'background' }, () => {
          refreshCombinedScore(articleId);
        });
        if (scoredFeedbackSnapshots.size >= MAX_SCORED_SNAPSHOTS) {
          const oldestKey = scoredFeedbackSnapshots.keys().next().value;
          if (oldestKey !== undefined) {
            scoredFeedbackSnapshots.delete(oldestKey);
          }
        }
        scoredFeedbackSnapshots.delete(articleId);
        scoredFeedbackSnapshots.set(articleId, {
          db,
          scoredAt: now,
          revision: profileRevision,
          feedbackTimestamp: profileFeedbackTimestamp,
        });
        return true;
      })
      .immediate();
    if (stored && observer) observer.stored = true;
    return stored
      ? {
          ...outcome,
          feedbackRevision: profileRevision,
          feedbackTimestamp: profileFeedbackTimestamp,
        }
      : null;
  } catch (error) {
    const message = truncateError(error, [apiKey]);
    const suppressError = db
      .transaction(() => {
        const currentRevision = getRankingFeedbackRevision();
        const currentProvider = getRankingProviderSnapshot();
        if (
          currentProvider.provider !== providerSnapshot.provider ||
          currentProvider.revision !== providerSnapshot.revision ||
          !isRankingProviderConfigured(currentProvider.provider)
        ) {
          markArticleForRankingRefresh(articleId, currentRevision);
          return true;
        }
        if (
          !analysisChanged() &&
          !articleSnapshotChanged() &&
          currentRevision === profileRevision
        ) {
          db.prepare(
            'UPDATE articles SET jev_processed_at = ?, jev_error = ? WHERE id = ?',
          ).run(Date.now(), message, articleId);
        }
        return false;
      })
      .immediate();
    if (suppressError) return null;
    throw new Error(
      `${providerSnapshot.provider === 'jev' ? 'Jev' : 'SubQ'} scoring failed for ${articleId}: ${message}`,
      { cause: error },
    );
  }
}

export async function scoreArticleWithJev(
  articleId: string,
): Promise<number | null> {
  const result = await scoreArticleWithJevInternal(articleId);
  return result ? result.score : null;
}

export async function processJevArticle(
  articleId: string,
): Promise<{ model: string; usage?: Record<string, unknown> } | void> {
  const result = await scoreArticleWithJevInternal(articleId);
  if (!result) return;
  return {
    model: result.model,
    ...(result.usage ? { usage: result.usage } : {}),
  };
}
