import { isDeepStrictEqual } from 'node:util';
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
// Expiry also picks up gradual changes in the 45-day preference decay.
const READER_PROFILE_CACHE_TTL_MS = 60 * 60 * 1000;
const MIN_PROFILE_STRENGTH = 0.08;

type ReaderProfileCacheEntry = {
  db: ReturnType<typeof getDb>;
  revision: number;
  signature: string;
  createdAt: number;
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
  author: string | null;
  categories: string | null;
  publication_time: number;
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

type ExternalRankingProvider = Exclude<RankingProvider, 'local'>;

function readApiKey(provider: ExternalRankingProvider): string {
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

/** Whether external ranking jobs can run. Local never needs a provider key. */
export function isRankingProviderConfigured(
  provider = getRankingProviderSnapshot().provider,
): boolean {
  return provider !== 'local' && Boolean(readApiKey(provider));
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

const SOURCE_DECISIONS =
  "'open', 'read', 'thumbs_up', 'boost', 'save', 'thumbs_down', 'hide'";

function manualDecision(row: string): string {
  const metadata = `CASE WHEN json_valid(${row}.metadata) THEN ${row}.metadata ELSE '{}' END`;
  return `${row}.interaction_type IN (${SOURCE_DECISIONS})
    AND COALESCE(json_extract(${metadata}, '$.auto'), 0) = 0
    AND COALESCE(json_extract(${metadata}, '$.training_reset_at'), 0) = 0`;
}

// Install only on a connection that uses a ranking provider. TEMP triggers
// follow local writes and roll back with them. SQLite data_version catches
// commits on other connections. Neither has to scan the interaction log.
function watchProfileInputs(db: ReturnType<typeof getDb>): void {
  const changes = [
    `INSERT ON main.user_interactions WHEN ${manualDecision('NEW')}`,
    `DELETE ON main.user_interactions WHEN ${manualDecision('OLD')}`,
    `UPDATE OF article_id, interaction_type, timestamp, metadata ON main.user_interactions
       WHEN (${manualDecision('OLD')}) OR (${manualDecision('NEW')})`,
    'INSERT ON main.user_preference_memory',
    'DELETE ON main.user_preference_memory',
    'UPDATE ON main.user_preference_memory',
    `UPDATE OF thumbs_up, thumbs_down, rejected, feed_id ON main.articles
       WHEN OLD.thumbs_up IS NOT NEW.thumbs_up OR OLD.thumbs_down IS NOT NEW.thumbs_down
         OR OLD.rejected IS NOT NEW.rejected OR OLD.feed_id IS NOT NEW.feed_id`,
    `UPDATE OF title, url ON main.feeds
       WHEN OLD.title IS NOT NEW.title OR OLD.url IS NOT NEW.url`,
  ];
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS reader_profile_clock (tick INTEGER NOT NULL);
    INSERT INTO temp.reader_profile_clock SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM temp.reader_profile_clock);
    ${changes
      .map(
        (change, index) => `
      CREATE TEMP TRIGGER IF NOT EXISTS reader_profile_change_${index}
      AFTER ${change} BEGIN
        UPDATE reader_profile_clock SET tick = tick + 1;
      END;`,
      )
      .join('\n')}
  `);
}

function getReaderProfile(): Record<string, unknown> {
  const db = getDb();
  const now = Date.now();
  // Never publish a profile using uncommitted choices or a rolled-back clock.
  if (db.inTransaction) return buildReaderProfile(db, now);
  if (readerProfileCache?.db !== db) watchProfileInputs(db);
  const revision = getRankingFeedbackRevision(db);
  const signature = db
    .prepare(
      "SELECT tick || '/' || data_version FROM temp.reader_profile_clock CROSS JOIN pragma_data_version",
    )
    .pluck()
    .get() as string;
  if (
    readerProfileCache &&
    readerProfileCache.db === db &&
    readerProfileCache.revision === revision &&
    readerProfileCache.signature === signature &&
    now >= readerProfileCache.createdAt &&
    now < readerProfileCache.expiresAt
  ) {
    return readerProfileCache.profile;
  }

  // Use idx_user_interactions_manual_watermark to expire before a future
  // decision becomes eligible even if nothing writes to the database.
  const nextDecision = db
    .prepare(
      `
    SELECT timestamp FROM user_interactions
    WHERE timestamp > ? AND +interaction_type IN (${SOURCE_DECISIONS})
      AND CASE WHEN json_valid(metadata) = 1 AND (metadata ->> '$.auto') IS NOT NULL
               THEN (metadata ->> '$.auto') ELSE 0 END = 0
    ORDER BY timestamp LIMIT 1`,
    )
    .pluck()
    .get(now) as number | undefined;
  const profile = buildReaderProfile(db, now);
  readerProfileCache = {
    db,
    revision,
    signature,
    createdAt: now,
    expiresAt: Math.min(
      now + READER_PROFILE_CACHE_TTL_MS,
      nextDecision ?? Infinity,
    ),
    profile,
  };
  return profile;
}

function buildReaderProfile(
  db: ReturnType<typeof getDb>,
  now: number,
): Record<string, unknown> {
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
          WHERE ${manualDecision('ui')}
            AND ui.timestamp <= ?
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

  return {
    positive_preferences: positivePreferences,
    negative_preferences: negativePreferences,
    ...rankSources(sourceRows),
  };
}

function getArticle(
  articleId: string,
  includeRead = false,
): ArticleJevRow | undefined {
  return getDb()
    .prepare(
      `
        SELECT a.title, a.summary, a.content,
               a.author, a.categories,
               COALESCE(NULLIF(a.published_at, 0), a.fetched_at, 0) AS publication_time,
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
          AND (? OR COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
      `,
    )
    .get(articleId, Number(includeRead)) as ArticleJevRow | undefined;
}

function buildState(article: ArticleJevRow): Record<string, unknown> {
  const hasReadyAnalysis = article.ai_analysis_status === 'ready';
  const publishedAt = Number(article.publication_time);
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

// Cancel outstanding requests in this process as soon as Local is saved.
// The persisted revision also protects against late replies from other workers.
let rankingRequests = new AbortController();

export function cancelRankingRequests(): void {
  rankingRequests.abort();
  rankingRequests = new AbortController();
}

async function requestRankingScore(
  provider: ExternalRankingProvider,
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
      signal: AbortSignal.any([
        rankingRequests.signal,
        AbortSignal.timeout(20_000),
      ]),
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
  const { provider } = providerSnapshot;
  if (provider === 'local') return null;
  const apiKey = readApiKey(provider);
  if (!apiKey) return null;

  const article = getArticle(articleId);
  if (!article) return null;

  const db = getDb();
  const profileRevision = getRankingFeedbackRevision();
  const profileFeedbackTimestamp = getLatestRankingFeedbackTimestamp(db) ?? 0;
  // Reuse the exact source fields that produced the request. Opening a
  // story while the response is in flight does not change those fields.
  const articleSnapshotChanged = () =>
    !isDeepStrictEqual(getArticle(articleId, true), article);
  const selectionChanged = () => {
    const current = getRankingProviderSnapshot();
    return (
      current.provider !== provider ||
      current.revision !== providerSnapshot.revision
    );
  };

  try {
    const outcome = await requestRankingScore(
      provider,
      buildState(article),
      apiKey,
    );
    const stored = db
      .transaction(() => {
        // The new provider selection has its own queue. Re-marking from an
        // obsolete request can invalidate a replacement score or delay it.
        if (selectionChanged()) return false;
        const currentRevision = getRankingFeedbackRevision();
        if (
          currentRevision !== profileRevision ||
          readApiKey(provider) !== apiKey ||
          articleSnapshotChanged()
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
        if (selectionChanged()) return true;
        const currentRevision = getRankingFeedbackRevision();
        if (readApiKey(provider) !== apiKey) {
          markArticleForRankingRefresh(articleId, currentRevision);
          return true;
        }
        if (currentRevision === profileRevision && !articleSnapshotChanged()) {
          db.prepare(
            'UPDATE articles SET jev_processed_at = ?, jev_error = ? WHERE id = ?',
          ).run(Date.now(), message, articleId);
        }
        return false;
      })
      .immediate();
    if (suppressError) return null;
    throw new Error(
      `${provider === 'jev' ? 'Jev' : 'SubQ'} scoring failed for ${articleId}: ${message}`,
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
