import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import crypto from 'node:crypto';
import { parseJsonTextArray } from '#lib/server/normalization.ts';
import {
  calculateCombinedScore,
  refreshCombinedScore,
} from '#lib/server/scoring.ts';
import { sqlArticleCrawlUnsettled } from '#lib/server/feed/enrichment-sql.ts';
import {
  MAX_PERSISTED_MATCHED_FEATURES,
  type AutoHideAttributionFeature,
  type MatchedAutoHideFeature,
} from '#lib/utils/preference-format.ts';
import {
  captureEffectiveScores,
  computeEffectiveArticleScore,
  recordScoreChangesFromBeforeMap,
  withScoreHistorySuppressed,
} from '#lib/server/score-history.ts';

type ArticleContext = {
  id: string;
  title: string;
  summary: string;
  content: string;
  author: string;
  categories: string;
  ai_topics: string;
  ai_entities: string;
  ai_content_type: string;
  ai_signals: string;
};

type Feature = {
  type: string;
  label: string;
  weight: number;
};

type PreferenceState = {
  adjustment: number;
  totalNegativeEvidence: number;
  matchedFeatures: MatchedAutoHideFeature[];
};

export type PreferenceMemoryDelta = {
  preferenceId: string;
  type: string;
  label: string;
  polarity: 'positive' | 'negative';
  delta: number;
  reversed?: boolean;
};

type PreferenceUpsertResult = {
  preferenceId: string;
  delta: number;
};

const TITLE_PHRASE_LIMIT = 8;
const MAX_AUTHOR_LENGTH = 512;
const DECAY_HALF_LIFE_DAYS = 45;
const SIGNAL_WEIGHTS: Record<string, number> = {
  official_announcement: 1.25,
  primary_source: 1.25,
  specific_details: 1.1,
  technical_depth: 1.25,
  data_driven: 1.2,
  actionable: 1.05,
  hands_on: 1.1,
  concrete_update: 1.1,
  cited_sources: 1.15,
  speculation: 1.35,
  rumor: 1.45,
  leak: 1.4,
  hype: 1.2,
  clickbait: 1.3,
  seo_filler: 1.1,
  opinion_only: 1.2,
  future_guessing: 1.3,
  thin_rewrite: 1.1,
  ad_copy: 1.1,
};
const POSITIVE_QUALITY_SIGNALS = new Set([
  'official_announcement',
  'primary_source',
  'specific_details',
  'technical_depth',
  'data_driven',
  'actionable',
  'hands_on',
  'concrete_update',
  'cited_sources',
]);
const NEGATIVE_QUALITY_SIGNALS = new Set([
  'speculation',
  'rumor',
  'leak',
  'hype',
  'clickbait',
  'seo_filler',
  'opinion_only',
  'future_guessing',
  'thin_rewrite',
  'ad_copy',
]);
const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'your',
  'have',
  'has',
  'are',
  'was',
  'were',
  'will',
  'would',
  'could',
  'should',
  'about',
  'into',
  'their',
  'there',
  'after',
  'before',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'how',
  'its',
  'his',
  'her',
  'our',
  'you',
  'new',
  'over',
  'under',
  'out',
  'off',
  'all',
  'not',
  'also',
  'just',
  'more',
  'than',
  'some',
  'very',
]);

function normalizeToken(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<![\p{L}\p{N}])c\+\+(?![\p{L}\p{N}])/gu, 'c_plus_plus')
    .replace(/(?<![\p{L}\p{N}])c#(?![\p{L}\p{N}])/gu, 'c_sharp')
    .replace(/(?<![\p{L}\p{N}])f#(?![\p{L}\p{N}])/gu, 'f_sharp')
    .replace(/(?<![\p{L}\p{N}])\.net(?![\p{L}\p{N}])/gu, 'dotnet')
    .replace(/(?<![\p{L}\p{N}])node\.js(?![\p{L}\p{N}])/gu, 'nodejs')
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .trim();
}

function normalizeLabel(text: string): string {
  return normalizeToken(text);
}

function stripDelimitedEmailSpans(
  text: string,
  open: string,
  close: string,
): string {
  let out = '';
  let cursor = 0;
  let atPos = -1;

  while (cursor < text.length) {
    let openIdx = text.indexOf(open, cursor);
    if (openIdx === -1) {
      out += cursor === 0 ? text : text.slice(cursor);
      break;
    }

    const closeIdx = text.indexOf(close, openIdx + 1);
    if (closeIdx === -1) {
      out += cursor === 0 ? text : text.slice(cursor);
      break;
    }

    let nextOpen = text.indexOf(open, openIdx + 1);
    while (nextOpen !== -1 && nextOpen < closeIdx) {
      openIdx = nextOpen;
      nextOpen = text.indexOf(open, openIdx + 1);
    }

    if (atPos <= openIdx) {
      atPos = text.indexOf('@', openIdx + 1);
    }

    if (atPos !== -1 && atPos < closeIdx) {
      out += text.slice(cursor, openIdx) + ' ';
      cursor = closeIdx + 1;
    } else if (atPos === -1) {
      out += cursor === 0 ? text : text.slice(cursor);
      break;
    } else {
      out += text.slice(cursor, closeIdx + 1);
      cursor = closeIdx + 1;
    }
  }

  return out;
}

export function parseAuthors(rawAuthor: string): string[] {
  const bounded = rawAuthor.slice(0, MAX_AUTHOR_LENGTH);
  const withoutAngleEmails = stripDelimitedEmailSpans(bounded, '<', '>');
  const withoutParenEmails = stripDelimitedEmailSpans(
    withoutAngleEmails,
    '(',
    ')',
  );
  const cleaned = withoutParenEmails
    .replace(/\s+/g, ' ')
    .replace(/^\s*by\s+/i, '')
    .trim();
  if (!cleaned) return [];

  const authors: string[] = [];
  const seen = new Set<string>();
  for (const part of cleaned.split(/[,;]| (?:&|and) /i)) {
    const normalized = normalizeLabel(part);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    authors.push(normalized);
    if (authors.length >= 4) break;
  }
  return authors;
}

function isSignalAllowedForPolarity(
  label: string,
  polarity: 'positive' | 'negative',
): boolean {
  const signal = label.startsWith('signal:')
    ? label.slice('signal:'.length)
    : label;
  if (polarity === 'negative' && POSITIVE_QUALITY_SIGNALS.has(signal)) {
    return false;
  }
  if (polarity === 'positive' && NEGATIVE_QUALITY_SIGNALS.has(signal)) {
    return false;
  }
  return true;
}

function parseJsonStringArray(
  value: string | null | undefined,
  normalizer: (value: string) => string,
  limit: number,
): string[] {
  return parseJsonTextArray(value, limit)
    .map((item) => normalizer(item))
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index);
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

function extractNGrams(tokens: string[], n: number): string[] {
  const ngrams: string[] = [];
  for (let i = 0; i <= tokens.length - n; i++) {
    const gram = tokens.slice(i, i + n);
    // Sort tokens to allow order-independent matching (e.g. "open source" == "source open")
    gram.sort();
    ngrams.push(gram.join(':'));
  }
  return ngrams;
}

function detectContentType(
  title: string,
  summary: string,
  content: string,
): string {
  const blob = `${title} ${summary} ${content}`.toLowerCase();
  if (
    /\bobituary\b|\bobit\b|\bin memoriam\b|\bpassed away\b|\bdied at\b|\bdeath of\b/.test(
      blob,
    )
  ) {
    return 'obituary';
  }
  if (/\bpodcast\b|\bepisode\b|\baudio\b/.test(blob)) {
    return 'podcast';
  }
  if (/\bvideo\b|\bwatch\b|\bstream\b/.test(blob)) {
    return 'video';
  }
  if (
    /\btutorial\b|\bguide\b|\bhow to\b|\bwalkthrough\b|\bexplainer\b/.test(blob)
  ) {
    return 'tutorial';
  }
  if (
    /\brelease notes?\b|\bchangelog\b|\bwhat'?s new\b|\bversion \d+/.test(blob)
  ) {
    return 'release_note';
  }
  if (/\breview\b|\bhands[- ]on\b|\bfirst look\b|\bpreview\b/.test(blob)) {
    return 'review';
  }
  if (/\binterview\b|\bq&a\b|\bquestions and answers\b/.test(blob)) {
    return 'interview';
  }
  if (
    /\bannouncement\b|\bannounces?\b|\blaunches?\b|\bintroduces?\b|\bdebuts?\b/.test(
      blob,
    )
  ) {
    return 'announcement';
  }
  if (/\banalysis\b|\bdeep dive\b|\bexplainer\b/.test(blob)) {
    return 'analysis';
  }
  if (/\bopinion\b|\beditorial\b|\bguest essay\b/.test(blob)) {
    return 'opinion';
  }
  return 'news';
}

function extractFeatures(ctx: ArticleContext): Feature[] {
  const features: Feature[] = [];
  const title = ctx.title || '';
  const summary = ctx.summary || '';
  const content = ctx.content || '';

  for (const author of parseAuthors(ctx.author || '')) {
    features.push({
      type: 'author',
      label: `author:${author}`,
      weight: 0.65,
    });
  }

  for (const category of parseJsonStringArray(
    ctx.categories || '[]',
    normalizeToken,
    5,
  )) {
    features.push({
      type: 'topic',
      label: `topic:${category}`,
      weight: 1.1,
    });
  }

  for (const topic of parseJsonStringArray(
    ctx.ai_topics || '[]',
    normalizeToken,
    8,
  )) {
    features.push({
      type: 'topic',
      label: `topic:${topic}`,
      weight: 1.5,
    });
  }

  for (const entity of parseJsonStringArray(
    ctx.ai_entities || '[]',
    normalizeToken,
    8,
  )) {
    features.push({
      type: 'entity',
      label: `entity:${entity}`,
      weight: 1.2,
    });
  }

  for (const signal of parseJsonStringArray(
    ctx.ai_signals || '[]',
    normalizeLabel,
    8,
  )) {
    features.push({
      type: 'signal',
      label: `signal:${signal}`,
      weight: SIGNAL_WEIGHTS[signal] || 1.05,
    });
  }

  const contentType =
    normalizeToken(ctx.ai_content_type || '') ||
    detectContentType(title, summary, content);
  if (contentType && contentType !== 'news' && contentType !== 'other') {
    features.push({
      type: 'content_type',
      label: `content_type:${contentType}`,
      weight: 1.8,
    });
  }
  if (contentType === 'obituary') {
    features.push({
      type: 'negative_filter',
      label: 'negative_filter:obituary',
      weight: 2.5,
    });
  }

  // Title phrases are useful for explicit feedback, but implicit reads/open
  // events are intentionally excluded from phrase learning below. This keeps
  // recurring feed boilerplate (for example, "Breakfast links") from
  // dominating the model.
  const tokens = tokenize(title);

  // Single tokens
  for (const token of tokens.slice(0, TITLE_PHRASE_LIMIT)) {
    features.push({ type: 'phrase', label: `phrase:${token}`, weight: 0.35 });
  }

  // Bigrams (2-word phrases)
  const bigrams = extractNGrams(tokens, 2);
  for (const gram of bigrams.slice(0, 5)) {
    features.push({ type: 'phrase', label: `phrase:${gram}`, weight: 0.75 });
  }

  // Trigrams (3-word phrases)
  const trigrams = extractNGrams(tokens, 3);
  for (const gram of trigrams.slice(0, 3)) {
    features.push({ type: 'phrase', label: `phrase:${gram}`, weight: 1.0 });
  }

  const dedup = new Map<string, Feature>();
  for (const feature of features) {
    dedup.set(`${feature.type}|${feature.label}`, feature);
  }
  return [...dedup.values()];
}

function getArticleContext(
  articleId: string,
  db: Database.Database = getDb(),
): ArticleContext | undefined {
  return db
    .prepare(
      `
    SELECT a.id, a.title, a.summary, substr(a.content, 1, 8000) AS content,
           substr(a.author, 1, 512) AS author, a.categories,
           COALESCE(am.topics, '[]') as ai_topics,
           COALESCE(am.entities, '[]') as ai_entities,
           COALESCE(am.content_type, '') as ai_content_type,
           COALESCE(am.signals, '[]') as ai_signals
    FROM articles a
    LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
    WHERE a.id = ?
  `,
    )
    .get(articleId) as ArticleContext | undefined;
}

const SQLITE_IN_CHUNK_SIZE = 400;

function getArticleContexts(
  articleIds: string[],
  db: Database.Database = getDb(),
): Map<string, ArticleContext> {
  const result = new Map<string, ArticleContext>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;
  // SQLite builds commonly cap bound parameters at 999. Keep each query below
  // that limit even when this helper is reused by a larger maintenance task.
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const ids = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    if (!ids.length) continue;
    const rows = db
      .prepare(
        `
        SELECT a.id, a.title, a.summary, substr(a.content, 1, 8000) AS content,
               substr(a.author, 1, 512) AS author, a.categories,
               COALESCE(am.topics, '[]') AS ai_topics,
               COALESCE(am.entities, '[]') AS ai_entities,
               COALESCE(am.content_type, '') AS ai_content_type,
               COALESCE(am.signals, '[]') AS ai_signals
        FROM articles a
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
        WHERE a.id IN (${ids.map(() => '?').join(', ')})
      `,
      )
      .all(...ids) as ArticleContext[];
    for (const row of rows) {
      result.set(row.id, row);
    }
  }
  return result;
}

/** Return normalized preference feature keys for a bounded set of articles. */
export function getPreferenceFeatureKeysForArticles(
  articleIds: string[],
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const [id, row] of getArticleContexts(articleIds)) {
    result.set(
      id,
      new Set(
        extractFeatures(row).map(
          (feature) => `${feature.type}|${feature.label}`,
        ),
      ),
    );
  }
  return result;
}

export type PreferenceMemoryInputRow = {
  id?: string;
  type: string;
  label: string;
  polarity: string;
  strength: number | null | undefined;
  raw_mass?: number | null | undefined;
  evidence_count: number | null | undefined;
  last_reinforced: number | null | undefined;
  explanation?: string | null | undefined;
  created_at?: number | null | undefined;
};

export type ResolvedNetPreference = {
  id: string;
  type: string;
  label: string;
  polarity: 'positive' | 'negative';
  strength: number;
  signedStrength: number;
  netMass: number;
  positiveStrength: number;
  negativeStrength: number;
  positiveMass: number;
  negativeMass: number;
  evidenceCount: number;
  positiveEvidenceCount: number;
  negativeEvidenceCount: number;
  opposingEvidenceCount: number;
  positiveDecayedEvidence: number;
  negativeDecayedEvidence: number;
  lastReinforced: number;
  explanation: string;
  createdAt: number;
};

export type ArchivedPreferenceInputRow = {
  original_id?: string;
  id?: string;
  type: string;
  label: string;
  polarity: string;
  strength: number | null | undefined;
  raw_mass?: number | null | undefined;
  evidence_count: number | null | undefined;
  last_reinforced: number | null | undefined;
  explanation?: string | null | undefined;
  created_at?: number | null | undefined;
  archive_reason?: string | null | undefined;
  archived_at?: number | null | undefined;
};

export type ResolvedArchivedPreference = {
  id: string;
  originalId: string;
  type: string;
  label: string;
  polarity: 'positive' | 'negative' | 'neutral';
  strength: number;
  signedStrength: number;
  netMass: number;
  positiveStrength: number;
  negativeStrength: number;
  positiveMass: number;
  negativeMass: number;
  evidenceCount: number;
  positiveEvidenceCount: number;
  negativeEvidenceCount: number;
  opposingEvidenceCount: number;
  positiveDecayedEvidence: number;
  negativeDecayedEvidence: number;
  lastReinforced: number;
  explanation: string;
  createdAt: number;
  archiveReason: 'user_deleted' | 'reset_training';
  archivedAt: number;
};

const NET_MASS_EPSILON = 1e-12;

export function getDecayMultiplier(
  lastReinforced: number,
  now = Date.now(),
  decayMissingFromEpoch = false,
): number {
  const missing = !lastReinforced || !Number.isFinite(lastReinforced);
  if (missing && !decayMissingFromEpoch) return 1;
  const effectiveLastReinforced = missing ? 0 : lastReinforced;
  const ageDays = Math.max(
    0,
    (now - effectiveLastReinforced) / (24 * 60 * 60 * 1000),
  );
  return Math.pow(0.5, ageDays / DECAY_HALF_LIFE_DAYS);
}

export function readStoredStrengthAndMass(
  strength: number | null | undefined,
  rawMass: number | null | undefined,
): { storedStrength: number; storedMass: number } {
  const rawStrength = Number(strength || 0);
  const storedStrength = Math.max(
    0,
    Math.min(1, Number.isFinite(rawStrength) ? rawStrength : 0),
  );
  const rawMassNumber = rawMass != null ? Number(rawMass) : rawStrength;
  const storedMass = Math.max(
    storedStrength,
    Number.isFinite(rawMassNumber) ? rawMassNumber : 0,
  );
  return { storedStrength, storedMass };
}

export function getDecayedStrength(
  strength: number,
  lastReinforced: number,
  nowOrOptions?: number | { now?: number; decayMissingFromEpoch?: boolean },
): number {
  const now =
    typeof nowOrOptions === 'number'
      ? nowOrOptions
      : (nowOrOptions?.now ?? Date.now());
  const decayMissingFromEpoch =
    typeof nowOrOptions === 'object' && nowOrOptions !== null
      ? Boolean(nowOrOptions.decayMissingFromEpoch)
      : false;
  const clampedStrength = Math.max(
    0,
    Math.min(1, Number.isFinite(strength) ? strength : 0),
  );
  if (
    !decayMissingFromEpoch &&
    (!lastReinforced || !Number.isFinite(lastReinforced))
  ) {
    return clampedStrength;
  }
  return Math.max(
    0,
    Math.min(
      1,
      clampedStrength *
        getDecayMultiplier(lastReinforced, now, decayMissingFromEpoch),
    ),
  );
}

type PolarityRepresentative = {
  id: string;
  decayedMass: number;
  lastReinforced: number;
  explanation: string;
  createdAt: number;
};

export function resolveNetPreferences(
  rows: Iterable<PreferenceMemoryInputRow>,
  options: {
    now?: number;
    decayMissingFromEpoch?: boolean;
    normalizeKey?: (
      row: PreferenceMemoryInputRow,
    ) => { type: string; label: string } | null;
  } = {},
): ResolvedNetPreference[] {
  const now = options.now ?? Date.now();
  const decayMissingFromEpoch = Boolean(options.decayMissingFromEpoch);
  const grouped = new Map<
    string,
    {
      type: string;
      label: string;
      positiveStrength: number;
      negativeStrength: number;
      positiveMass: number;
      negativeMass: number;
      positiveEvidenceCount: number;
      negativeEvidenceCount: number;
      positiveDecayedEvidence: number;
      negativeDecayedEvidence: number;
      positiveRep: PolarityRepresentative | null;
      negativeRep: PolarityRepresentative | null;
    }
  >();

  for (const row of rows) {
    const normalized = options.normalizeKey
      ? options.normalizeKey(row)
      : { type: row.type, label: row.label };
    if (!normalized || !normalized.type || !normalized.label) continue;
    const polarity =
      row.polarity === 'negative'
        ? 'negative'
        : row.polarity === 'positive'
          ? 'positive'
          : null;
    if (!polarity) continue;

    const evidence = Math.max(0, Number(row.evidence_count ?? 0));
    if (evidence <= 0) continue;

    const lastReinforced = Number(row.last_reinforced || 0);
    const decayMultiplier = getDecayMultiplier(
      lastReinforced,
      now,
      decayMissingFromEpoch,
    );
    const { storedStrength, storedMass } = readStoredStrengthAndMass(
      row.strength,
      row.raw_mass,
    );
    const decayedStrength = storedStrength * decayMultiplier;
    const decayedMass = storedMass * decayMultiplier;
    const decayedEvidence = evidence * decayMultiplier;

    const key = `${normalized.type}|${normalized.label}`;
    const current = grouped.get(key) || {
      type: normalized.type,
      label: normalized.label,
      positiveStrength: 0,
      negativeStrength: 0,
      positiveMass: 0,
      negativeMass: 0,
      positiveEvidenceCount: 0,
      negativeEvidenceCount: 0,
      positiveDecayedEvidence: 0,
      negativeDecayedEvidence: 0,
      positiveRep: null,
      negativeRep: null,
    };

    const candidateRep: PolarityRepresentative = {
      id: String(row.id || ''),
      decayedMass,
      lastReinforced,
      explanation: String(row.explanation || ''),
      createdAt: Number(row.created_at || 0),
    };

    if (polarity === 'positive') {
      current.positiveStrength = Math.min(
        1,
        current.positiveStrength + decayedStrength,
      );
      current.positiveMass += decayedMass;
      current.positiveEvidenceCount += evidence;
      current.positiveDecayedEvidence += decayedEvidence;
      if (
        !current.positiveRep ||
        candidateRep.decayedMass > current.positiveRep.decayedMass ||
        (candidateRep.decayedMass === current.positiveRep.decayedMass &&
          candidateRep.lastReinforced > current.positiveRep.lastReinforced)
      ) {
        current.positiveRep = candidateRep;
      }
    } else {
      current.negativeStrength = Math.min(
        1,
        current.negativeStrength + decayedStrength,
      );
      current.negativeMass += decayedMass;
      current.negativeEvidenceCount += evidence;
      current.negativeDecayedEvidence += decayedEvidence;
      if (
        !current.negativeRep ||
        candidateRep.decayedMass > current.negativeRep.decayedMass ||
        (candidateRep.decayedMass === current.negativeRep.decayedMass &&
          candidateRep.lastReinforced > current.negativeRep.lastReinforced)
      ) {
        current.negativeRep = candidateRep;
      }
    }

    grouped.set(key, current);
  }

  const resolved: ResolvedNetPreference[] = [];
  for (const item of grouped.values()) {
    const netMass = item.positiveMass - item.negativeMass;
    if (Math.abs(netMass) <= NET_MASS_EPSILON) continue;

    const polarity: 'positive' | 'negative' =
      netMass > 0 ? 'positive' : 'negative';
    const winningStrength =
      polarity === 'positive' ? item.positiveStrength : item.negativeStrength;
    const strength = Math.min(1, Math.min(winningStrength, Math.abs(netMass)));
    if (strength <= NET_MASS_EPSILON) continue;

    const rep = polarity === 'positive' ? item.positiveRep : item.negativeRep;
    const evidenceCount =
      polarity === 'positive'
        ? item.positiveEvidenceCount
        : item.negativeEvidenceCount;
    const opposingEvidenceCount =
      polarity === 'positive'
        ? item.negativeEvidenceCount
        : item.positiveEvidenceCount;

    resolved.push({
      id: rep?.id || '',
      type: item.type,
      label: item.label,
      polarity,
      strength,
      signedStrength: polarity === 'positive' ? strength : -strength,
      netMass,
      positiveStrength: item.positiveStrength,
      negativeStrength: item.negativeStrength,
      positiveMass: item.positiveMass,
      negativeMass: item.negativeMass,
      evidenceCount,
      positiveEvidenceCount: item.positiveEvidenceCount,
      negativeEvidenceCount: item.negativeEvidenceCount,
      opposingEvidenceCount,
      positiveDecayedEvidence: item.positiveDecayedEvidence,
      negativeDecayedEvidence: item.negativeDecayedEvidence,
      lastReinforced: rep?.lastReinforced || 0,
      explanation: rep?.explanation || '',
      createdAt: rep?.createdAt || 0,
    });
  }

  return resolved;
}

type ArchivedPolarityRepresentative = PolarityRepresentative & {
  archivedAt: number;
};

function isPreferredArchiveRepresentative(
  candidate: ArchivedPolarityRepresentative,
  current: ArchivedPolarityRepresentative | null,
): boolean {
  if (!current) return true;
  if (candidate.decayedMass !== current.decayedMass) {
    return candidate.decayedMass > current.decayedMass;
  }
  if (candidate.lastReinforced !== current.lastReinforced) {
    return candidate.lastReinforced > current.lastReinforced;
  }
  if (candidate.archivedAt !== current.archivedAt) {
    return candidate.archivedAt > current.archivedAt;
  }
  return candidate.id.localeCompare(current.id) < 0;
}

export function resolveArchivedPreferences(
  rows: Iterable<ArchivedPreferenceInputRow>,
  options: {
    now?: number;
    decayMissingFromEpoch?: boolean;
    normalizeKey?: (
      row: ArchivedPreferenceInputRow,
    ) => { type: string; label: string } | null;
  } = {},
): ResolvedArchivedPreference[] {
  const now = options.now ?? Date.now();
  const decayMissingFromEpoch = Boolean(options.decayMissingFromEpoch);
  const validRows: PreferenceMemoryInputRow[] = [];
  const grouped = new Map<
    string,
    {
      type: string;
      label: string;
      positiveStrength: number;
      negativeStrength: number;
      positiveMass: number;
      negativeMass: number;
      positiveEvidenceCount: number;
      negativeEvidenceCount: number;
      positiveDecayedEvidence: number;
      negativeDecayedEvidence: number;
      positiveRep: ArchivedPolarityRepresentative | null;
      negativeRep: ArchivedPolarityRepresentative | null;
      archiveReason: 'user_deleted' | 'reset_training';
      archivedAt: number;
    }
  >();

  for (const row of rows) {
    const archiveReason =
      row.archive_reason === 'reset_training'
        ? 'reset_training'
        : row.archive_reason === 'user_deleted'
          ? 'user_deleted'
          : null;
    if (!archiveReason) continue;

    const normalized = options.normalizeKey
      ? options.normalizeKey(row)
      : { type: row.type, label: row.label };
    if (!normalized) continue;
    const trimmedType = (normalized.type || '').trim();
    const trimmedLabel = (normalized.label || '').trim();
    if (!trimmedType || !trimmedLabel) continue;
    const lowerLabel = trimmedLabel.toLowerCase();
    if (
      lowerLabel.includes('objectobject') ||
      lowerLabel.includes('[object') ||
      lowerLabel.includes('undefined')
    ) {
      continue;
    }

    const polarity =
      row.polarity === 'negative'
        ? 'negative'
        : row.polarity === 'positive'
          ? 'positive'
          : null;
    if (!polarity) continue;

    const rowId = String(row.original_id ?? row.id ?? '').trim();
    if (!rowId) continue;

    const evidence = Math.max(0, Number(row.evidence_count ?? 0));
    if (evidence <= 0) continue;

    const lastReinforced = Number(row.last_reinforced || 0);
    const archivedAt = Number(row.archived_at || 0);
    const decayMultiplier = getDecayMultiplier(
      lastReinforced,
      now,
      decayMissingFromEpoch,
    );
    const { storedStrength, storedMass } = readStoredStrengthAndMass(
      row.strength,
      row.raw_mass,
    );
    const decayedStrength = storedStrength * decayMultiplier;
    const decayedMass = storedMass * decayMultiplier;
    const decayedEvidence = evidence * decayMultiplier;

    validRows.push({
      id: rowId,
      type: normalized.type,
      label: normalized.label,
      polarity,
      strength: row.strength,
      raw_mass: row.raw_mass,
      evidence_count: evidence,
      last_reinforced: lastReinforced,
      explanation: row.explanation,
      created_at: row.created_at,
    });

    const key = `${normalized.type}|${normalized.label}`;
    const existing = grouped.get(key);
    const current = existing || {
      type: normalized.type,
      label: normalized.label,
      positiveStrength: 0,
      negativeStrength: 0,
      positiveMass: 0,
      negativeMass: 0,
      positiveEvidenceCount: 0,
      negativeEvidenceCount: 0,
      positiveDecayedEvidence: 0,
      negativeDecayedEvidence: 0,
      positiveRep: null,
      negativeRep: null,
      archiveReason,
      archivedAt,
    };

    if (existing && archivedAt > current.archivedAt) {
      current.archivedAt = archivedAt;
      current.archiveReason = archiveReason;
    }

    const candidateRep: ArchivedPolarityRepresentative = {
      id: rowId,
      decayedMass,
      lastReinforced,
      explanation: String(row.explanation || ''),
      createdAt: Number(row.created_at || 0),
      archivedAt,
    };

    if (polarity === 'positive') {
      current.positiveStrength = Math.min(
        1,
        current.positiveStrength + decayedStrength,
      );
      current.positiveMass += decayedMass;
      current.positiveEvidenceCount += evidence;
      current.positiveDecayedEvidence += decayedEvidence;
      if (isPreferredArchiveRepresentative(candidateRep, current.positiveRep)) {
        current.positiveRep = candidateRep;
      }
    } else {
      current.negativeStrength = Math.min(
        1,
        current.negativeStrength + decayedStrength,
      );
      current.negativeMass += decayedMass;
      current.negativeEvidenceCount += evidence;
      current.negativeDecayedEvidence += decayedEvidence;
      if (isPreferredArchiveRepresentative(candidateRep, current.negativeRep)) {
        current.negativeRep = candidateRep;
      }
    }

    grouped.set(key, current);
  }

  const netByKey = new Map(
    resolveNetPreferences(validRows, {
      now,
      decayMissingFromEpoch,
    }).map((item) => [`${item.type}|${item.label}`, item]),
  );

  const resolved: ResolvedArchivedPreference[] = [];
  for (const [key, item] of grouped.entries()) {
    const net = netByKey.get(key);
    const hasBothPolarities =
      item.positiveEvidenceCount > 0 && item.negativeEvidenceCount > 0;

    let polarity: 'positive' | 'negative' | 'neutral';
    let strength: number;
    let signedStrength: number;
    let netMass: number;
    let positiveStrength: number;
    let negativeStrength: number;
    let positiveMass: number;
    let negativeMass: number;
    let evidenceCount: number;
    let positiveEvidenceCount: number;
    let negativeEvidenceCount: number;
    let opposingEvidenceCount: number;
    let positiveDecayedEvidence: number;
    let negativeDecayedEvidence: number;

    if (net) {
      polarity = net.polarity;
      strength = net.strength;
      signedStrength = net.signedStrength;
      netMass = net.netMass;
      positiveStrength = net.positiveStrength;
      negativeStrength = net.negativeStrength;
      positiveMass = net.positiveMass;
      negativeMass = net.negativeMass;
      evidenceCount = net.evidenceCount;
      positiveEvidenceCount = net.positiveEvidenceCount;
      negativeEvidenceCount = net.negativeEvidenceCount;
      opposingEvidenceCount = net.opposingEvidenceCount;
      positiveDecayedEvidence = net.positiveDecayedEvidence;
      negativeDecayedEvidence = net.negativeDecayedEvidence;
    } else {
      netMass = item.positiveMass - item.negativeMass;
      positiveStrength = item.positiveStrength;
      negativeStrength = item.negativeStrength;
      positiveMass = item.positiveMass;
      negativeMass = item.negativeMass;
      positiveEvidenceCount = item.positiveEvidenceCount;
      negativeEvidenceCount = item.negativeEvidenceCount;
      positiveDecayedEvidence = item.positiveDecayedEvidence;
      negativeDecayedEvidence = item.negativeDecayedEvidence;
      polarity = hasBothPolarities
        ? 'neutral'
        : item.positiveEvidenceCount > 0
          ? 'positive'
          : 'negative';
      strength = 0;
      signedStrength = 0;
      evidenceCount =
        polarity === 'negative'
          ? item.negativeEvidenceCount
          : item.positiveEvidenceCount;
      opposingEvidenceCount =
        polarity === 'negative'
          ? item.positiveEvidenceCount
          : item.negativeEvidenceCount;
    }

    let rep: ArchivedPolarityRepresentative | null;
    let explanation: string;
    if (polarity === 'positive') {
      rep = item.positiveRep;
      explanation = rep?.explanation || '';
    } else if (polarity === 'negative') {
      rep = item.negativeRep;
      explanation = rep?.explanation || '';
    } else {
      const posRep = item.positiveRep;
      const negRep = item.negativeRep;
      if (posRep && negRep) {
        rep = isPreferredArchiveRepresentative(negRep, posRep)
          ? negRep
          : posRep;
      } else {
        rep = posRep ?? negRep;
      }
      const otherRep = rep === posRep ? negRep : posRep;
      explanation = (rep?.explanation || '').trim()
        ? rep!.explanation
        : (otherRep?.explanation || '').trim()
          ? otherRep!.explanation
          : '';
    }

    const resolvedId = rep?.id || net?.id || '';
    if (!resolvedId) continue;

    resolved.push({
      id: resolvedId,
      originalId: resolvedId,
      type: item.type,
      label: item.label,
      polarity,
      strength,
      signedStrength,
      netMass,
      positiveStrength,
      negativeStrength,
      positiveMass,
      negativeMass,
      evidenceCount,
      positiveEvidenceCount,
      negativeEvidenceCount,
      opposingEvidenceCount,
      positiveDecayedEvidence,
      negativeDecayedEvidence,
      lastReinforced: rep?.lastReinforced || 0,
      explanation,
      createdAt: rep?.createdAt || 0,
      archiveReason: item.archiveReason,
      archivedAt: item.archivedAt,
    });
  }

  return resolved;
}

function upsertPreference(
  type: string,
  label: string,
  polarity: 'positive' | 'negative',
  delta: number,
): PreferenceUpsertResult {
  const db = getDb();
  const now = Date.now();
  const existing = db
    .prepare(
      'SELECT id, strength, raw_mass, evidence_count, last_reinforced FROM user_preference_memory WHERE type = ? AND label = ? AND polarity = ? ORDER BY COALESCE(raw_mass, strength) DESC, last_reinforced DESC LIMIT 1',
    )
    .get(type, label, polarity) as
    | {
        id: string;
        strength: number;
        raw_mass: number | null;
        evidence_count: number;
        last_reinforced: number;
      }
    | undefined;

  if (existing) {
    const decayMultiplier = getDecayMultiplier(existing.last_reinforced, now);
    const { storedStrength, storedMass } = readStoredStrengthAndMass(
      existing.strength,
      existing.raw_mass,
    );
    const decayedStrength = storedStrength * decayMultiplier;
    const decayedMass = storedMass * decayMultiplier;
    const nextStrength = Math.max(0, Math.min(1, decayedStrength + delta));
    const nextMass = Math.max(0, decayedMass + delta);
    db.prepare(
      'UPDATE user_preference_memory SET strength = ?, raw_mass = ?, evidence_count = ?, last_reinforced = ? WHERE id = ?',
    ).run(
      nextStrength,
      nextMass,
      (existing.evidence_count || 0) + 1,
      now,
      existing.id,
    );
    return { preferenceId: existing.id, delta: nextMass - decayedMass };
  }

  const rawMass = Math.max(0.02, delta);
  const strength = Math.min(1, rawMass);
  const preferenceId = crypto.randomUUID();
  db.prepare(
    'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    preferenceId,
    label,
    type,
    polarity,
    strength,
    rawMass,
    1,
    now,
    '',
    now,
  );
  return { preferenceId, delta: rawMass };
}

function interactionPolarityDeltas(type: InteractionType): {
  positiveDelta: number;
  negativeDelta: number;
} {
  const positiveDelta =
    type === 'boost'
      ? 0.45
      : type === 'thumbs_up'
        ? 0.24
        : type === 'save'
          ? 0.28
          : type === 'open'
            ? 0.03
            : type === 'read'
              ? 0.01
              : 0;
  const negativeDelta =
    type === 'thumbs_down' ? 0.3 : type === 'hide' ? 0.04 : 0;
  return { positiveDelta, negativeDelta };
}

export function updatePreferenceMemoryFromInteraction(
  articleId: string,
  type: InteractionType,
  capturedDeltas?: PreferenceMemoryDelta[],
): string[] {
  const { positiveDelta, negativeDelta } = interactionPolarityDeltas(type);
  if (!positiveDelta && !negativeDelta) return [];

  const ctx = getArticleContext(articleId);
  if (!ctx) return [];
  const features = extractFeatures(ctx);
  const isImplicitFeedback = type === 'open' || type === 'read';
  const changedFeatureKeys: string[] = [];

  for (const feature of features) {
    if (isImplicitFeedback && feature.type === 'phrase') continue;
    if (feature.type === 'signal') {
      if (
        negativeDelta > 0 &&
        positiveDelta === 0 &&
        !isSignalAllowedForPolarity(feature.label, 'negative')
      ) {
        continue;
      }
      if (
        positiveDelta > 0 &&
        negativeDelta === 0 &&
        !isSignalAllowedForPolarity(feature.label, 'positive')
      ) {
        continue;
      }
    }
    changedFeatureKeys.push(`${feature.type}|${feature.label}`);
    if (negativeDelta) {
      const update = upsertPreference(
        feature.type,
        feature.label,
        'negative',
        negativeDelta * feature.weight,
      );
      capturedDeltas?.push({
        preferenceId: update.preferenceId,
        type: feature.type,
        label: feature.label,
        polarity: 'negative',
        delta: update.delta,
      });
    }
    if (positiveDelta) {
      const update = upsertPreference(
        feature.type,
        feature.label,
        'positive',
        positiveDelta * feature.weight,
      );
      capturedDeltas?.push({
        preferenceId: update.preferenceId,
        type: feature.type,
        label: feature.label,
        polarity: 'positive',
        delta: update.delta,
      });
    }
  }
  return changedFeatureKeys;
}

/** Batch preference memory updates across multiple article interactions. */
export function updatePreferenceMemoryFromInteractions(
  items: Array<{ articleId: string; type: InteractionType }>,
): {
  changedFeatureKeys: string[];
  deltasByItem: PreferenceMemoryDelta[][];
} {
  const deltasByItem: PreferenceMemoryDelta[][] = items.map(() => []);
  if (!items.length) return { changedFeatureKeys: [], deltasByItem };

  const activeItems = items
    .map((item, index) => ({
      ...item,
      index,
      ...interactionPolarityDeltas(item.type),
    }))
    .filter((item) => item.positiveDelta > 0 || item.negativeDelta > 0);
  if (!activeItems.length) return { changedFeatureKeys: [], deltasByItem };

  const contexts = getArticleContexts(
    activeItems.map((item) => item.articleId),
  );
  const featuresByArticle = new Map<string, Feature[]>();
  const uniqueFeaturePairs = new Map<string, [string, string]>();

  for (const item of activeItems) {
    const ctx = contexts.get(item.articleId);
    if (!ctx) continue;
    let features = featuresByArticle.get(item.articleId);
    if (!features) {
      features = extractFeatures(ctx);
      featuresByArticle.set(item.articleId, features);
    }
    const isImplicitFeedback = item.type === 'open' || item.type === 'read';
    for (const feature of features) {
      if (isImplicitFeedback && feature.type === 'phrase') continue;
      uniqueFeaturePairs.set(`${feature.type}\0${feature.label}`, [
        feature.type,
        feature.label,
      ]);
    }
  }

  if (!uniqueFeaturePairs.size) return { changedFeatureKeys: [], deltasByItem };

  type MutablePrefRow = {
    id: string;
    type: string;
    label: string;
    polarity: 'positive' | 'negative';
    strength: number;
    raw_mass: number | null;
    evidence_count: number;
    last_reinforced: number;
    created_at: number;
    isNew: boolean;
    isDirty: boolean;
  };

  const db = getDb();
  const now = Date.now();
  const pairs = [...uniqueFeaturePairs.values()];
  const prefByTriple = new Map<string, MutablePrefRow>();

  for (let offset = 0; offset < pairs.length; offset += 350) {
    const chunk = pairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
         FROM user_preference_memory
         WHERE (type, label) IN (${placeholders})
         ORDER BY COALESCE(raw_mass, strength) DESC, last_reinforced DESC`,
      )
      .all(...params) as Array<{
      id: string;
      type: string;
      label: string;
      polarity: 'positive' | 'negative';
      strength: number;
      raw_mass: number | null;
      evidence_count: number;
      last_reinforced: number;
      created_at: number;
    }>;
    for (const row of rows) {
      const tripleKey = `${row.type}\0${row.label}\0${row.polarity}`;
      if (!prefByTriple.has(tripleKey)) {
        prefByTriple.set(tripleKey, {
          ...row,
          isNew: false,
          isDirty: false,
        });
      }
    }
  }

  const applyUpsert = (
    type: string,
    label: string,
    polarity: 'positive' | 'negative',
    delta: number,
  ): PreferenceUpsertResult => {
    const tripleKey = `${type}\0${label}\0${polarity}`;
    const existing = prefByTriple.get(tripleKey);
    if (existing) {
      const decayMultiplier = getDecayMultiplier(existing.last_reinforced, now);
      const { storedStrength, storedMass } = readStoredStrengthAndMass(
        existing.strength,
        existing.raw_mass,
      );
      const decayedStrength = storedStrength * decayMultiplier;
      const decayedMass = storedMass * decayMultiplier;
      const nextStrength = Math.max(0, Math.min(1, decayedStrength + delta));
      const nextMass = Math.max(0, decayedMass + delta);
      existing.strength = nextStrength;
      existing.raw_mass = nextMass;
      existing.evidence_count = (existing.evidence_count || 0) + 1;
      existing.last_reinforced = now;
      existing.isDirty = true;
      return { preferenceId: existing.id, delta: nextMass - decayedMass };
    }

    const rawMass = Math.max(0.02, delta);
    const strength = Math.min(1, rawMass);
    const preferenceId = crypto.randomUUID();
    prefByTriple.set(tripleKey, {
      id: preferenceId,
      type,
      label,
      polarity,
      strength,
      raw_mass: rawMass,
      evidence_count: 1,
      last_reinforced: now,
      created_at: now,
      isNew: true,
      isDirty: true,
    });
    return { preferenceId, delta: rawMass };
  };

  const changedFeatureKeys = new Set<string>();
  for (const item of activeItems) {
    const features = featuresByArticle.get(item.articleId);
    if (!features) continue;
    const isImplicitFeedback = item.type === 'open' || item.type === 'read';
    const itemDeltas = deltasByItem[item.index];
    for (const feature of features) {
      if (isImplicitFeedback && feature.type === 'phrase') continue;
      if (feature.type === 'signal') {
        if (
          item.negativeDelta > 0 &&
          item.positiveDelta === 0 &&
          !isSignalAllowedForPolarity(feature.label, 'negative')
        ) {
          continue;
        }
        if (
          item.positiveDelta > 0 &&
          item.negativeDelta === 0 &&
          !isSignalAllowedForPolarity(feature.label, 'positive')
        ) {
          continue;
        }
      }
      changedFeatureKeys.add(`${feature.type}|${feature.label}`);
      if (item.negativeDelta) {
        const update = applyUpsert(
          feature.type,
          feature.label,
          'negative',
          item.negativeDelta * feature.weight,
        );
        itemDeltas.push({
          preferenceId: update.preferenceId,
          type: feature.type,
          label: feature.label,
          polarity: 'negative',
          delta: update.delta,
        });
      }
      if (item.positiveDelta) {
        const update = applyUpsert(
          feature.type,
          feature.label,
          'positive',
          item.positiveDelta * feature.weight,
        );
        itemDeltas.push({
          preferenceId: update.preferenceId,
          type: feature.type,
          label: feature.label,
          polarity: 'positive',
          delta: update.delta,
        });
      }
    }
  }

  const toInsert: MutablePrefRow[] = [];
  const toUpdate: MutablePrefRow[] = [];
  for (const entry of prefByTriple.values()) {
    if (!entry.isDirty) continue;
    if (entry.isNew) toInsert.push(entry);
    else toUpdate.push(entry);
  }

  for (let offset = 0; offset < toInsert.length; offset += 80) {
    const chunk = toInsert.slice(offset, offset + 80);
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.label,
      row.type,
      row.polarity,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.last_reinforced,
      '',
      row.created_at,
    ]);
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  }

  for (let offset = 0; offset < toUpdate.length; offset += 150) {
    const chunk = toUpdate.slice(offset, offset + 150);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.last_reinforced,
    ]);
    db.prepare(
      `WITH updates(id, strength, raw_mass, evidence_count, last_reinforced) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_preference_memory
       SET strength = updates.strength,
           raw_mass = updates.raw_mass,
           evidence_count = updates.evidence_count,
           last_reinforced = updates.last_reinforced
       FROM updates
       WHERE user_preference_memory.id = updates.id`,
    ).run(...params);
  }

  return { changedFeatureKeys: [...changedFeatureKeys], deltasByItem };
}

/** Remove the preference contribution captured on one operation's interaction. */
export function reversePreferenceMemoryDeltas(
  value: unknown,
  interactionTimestamp: number,
): string[] {
  if (!Array.isArray(value)) return [];

  const reversedFeatureKeys: string[] = [];
  const db = getDb();
  const now = Date.now();
  const decayFactor = getDecayMultiplier(interactionTimestamp, now);
  const find = db.prepare(
    `SELECT id, strength, raw_mass, evidence_count, last_reinforced
     FROM user_preference_memory
     WHERE id = ? AND type = ? AND label = ? AND polarity = ?`,
  );
  const remove = db.prepare('DELETE FROM user_preference_memory WHERE id = ?');
  const update = db.prepare(
    `UPDATE user_preference_memory
     SET strength = ?, raw_mass = ?, evidence_count = ?, last_reinforced = ? WHERE id = ?`,
  );

  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const delta = item as Partial<PreferenceMemoryDelta>;
    if (
      typeof delta.preferenceId !== 'string' ||
      typeof delta.type !== 'string' ||
      typeof delta.label !== 'string' ||
      (delta.polarity !== 'positive' && delta.polarity !== 'negative') ||
      typeof delta.delta !== 'number' ||
      !Number.isFinite(delta.delta) ||
      delta.delta < 0
    ) {
      continue;
    }

    const existing = find.get(
      delta.preferenceId,
      delta.type,
      delta.label,
      delta.polarity,
    ) as
      | {
          id: string;
          strength: number;
          raw_mass: number | null;
          evidence_count: number;
          last_reinforced: number;
        }
      | undefined;
    if (!existing) {
      delta.reversed = false;
      continue;
    }

    delta.reversed = true;
    reversedFeatureKeys.push(`${delta.type}|${delta.label}`);
    const remainingEvidence = Math.max(0, existing.evidence_count - 1);
    const decayMultiplier = getDecayMultiplier(existing.last_reinforced, now);
    const { storedStrength, storedMass } = readStoredStrengthAndMass(
      existing.strength,
      existing.raw_mass,
    );
    const currentStrength = storedStrength * decayMultiplier;
    const currentMass = storedMass * decayMultiplier;
    const remainingMass = Math.max(0, currentMass - delta.delta * decayFactor);
    if (remainingEvidence === 0) {
      remove.run(existing.id);
    } else {
      const nextMass =
        remainingMass > 0 ? remainingMass : Math.min(currentMass, 0.02);
      const nextStrength = Math.max(0, Math.min(currentStrength, nextMass));
      update.run(nextStrength, nextMass, remainingEvidence, now, existing.id);
    }
  }
  return [...new Set(reversedFeatureKeys)];
}

/** Batch-reverse preference contributions across multiple undone interactions. */
export function reversePreferenceMemoryDeltasBatch(
  events: Array<{ deltas: unknown; timestamp: number }>,
): string[] {
  type ParsedReversalDelta = PreferenceMemoryDelta & {
    source: Partial<PreferenceMemoryDelta>;
  };
  const parsedEvents: Array<{
    deltas: ParsedReversalDelta[];
    timestamp: number;
  }> = [];
  const candidateIds = new Set<string>();

  for (const event of events) {
    if (!Array.isArray(event.deltas)) continue;
    const valid: ParsedReversalDelta[] = [];
    for (const item of event.deltas) {
      if (!item || typeof item !== 'object') continue;
      const delta = item as Partial<PreferenceMemoryDelta>;
      if (
        typeof delta.preferenceId !== 'string' ||
        typeof delta.type !== 'string' ||
        typeof delta.label !== 'string' ||
        (delta.polarity !== 'positive' && delta.polarity !== 'negative') ||
        typeof delta.delta !== 'number' ||
        !Number.isFinite(delta.delta) ||
        delta.delta < 0
      ) {
        continue;
      }
      valid.push({
        source: delta,
        preferenceId: delta.preferenceId,
        type: delta.type,
        label: delta.label,
        polarity: delta.polarity,
        delta: delta.delta,
      });
      candidateIds.add(delta.preferenceId);
    }
    if (valid.length > 0) {
      parsedEvents.push({ deltas: valid, timestamp: event.timestamp });
    }
  }

  if (!candidateIds.size) return [];

  const db = getDb();
  const now = Date.now();
  const ids = [...candidateIds];
  const existingById = new Map<
    string,
    {
      id: string;
      type: string;
      label: string;
      polarity: string;
      strength: number;
      raw_mass: number | null;
      evidence_count: number;
      last_reinforced: number;
    }
  >();

  for (let offset = 0; offset < ids.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced
         FROM user_preference_memory
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as Array<{
      id: string;
      type: string;
      label: string;
      polarity: string;
      strength: number;
      raw_mass: number | null;
      evidence_count: number;
      last_reinforced: number;
    }>;
    for (const row of rows) {
      existingById.set(row.id, { ...row });
    }
  }

  const reversedFeatureKeys = new Set<string>();
  const idsToDelete = new Set<string>();
  const idsToUpdate = new Set<string>();

  for (const event of parsedEvents) {
    const decayFactor = getDecayMultiplier(event.timestamp, now);

    for (const delta of event.deltas) {
      const existing = existingById.get(delta.preferenceId);
      if (
        !existing ||
        existing.type !== delta.type ||
        existing.label !== delta.label ||
        existing.polarity !== delta.polarity
      ) {
        delta.source.reversed = false;
        continue;
      }

      delta.source.reversed = true;
      reversedFeatureKeys.add(`${delta.type}|${delta.label}`);
      const remainingEvidence = Math.max(0, existing.evidence_count - 1);
      const decayMultiplier = getDecayMultiplier(existing.last_reinforced, now);
      const { storedStrength, storedMass } = readStoredStrengthAndMass(
        existing.strength,
        existing.raw_mass,
      );
      const currentStrength = storedStrength * decayMultiplier;
      const currentMass = storedMass * decayMultiplier;
      const remainingMass = Math.max(
        0,
        currentMass - delta.delta * decayFactor,
      );
      if (remainingEvidence === 0) {
        existingById.delete(existing.id);
        idsToUpdate.delete(existing.id);
        idsToDelete.add(existing.id);
      } else {
        const nextMass =
          remainingMass > 0 ? remainingMass : Math.min(currentMass, 0.02);
        const nextStrength = Math.max(0, Math.min(currentStrength, nextMass));
        existing.strength = nextStrength;
        existing.raw_mass = nextMass;
        existing.evidence_count = remainingEvidence;
        existing.last_reinforced = now;
        idsToUpdate.add(existing.id);
      }
    }
  }

  const deleteList = [...idsToDelete];
  for (
    let offset = 0;
    offset < deleteList.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = deleteList.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    db.prepare(
      `DELETE FROM user_preference_memory WHERE id IN (${chunk.map(() => '?').join(', ')})`,
    ).run(...chunk);
  }

  const updateList = [...idsToUpdate]
    .map((id) => existingById.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  for (let offset = 0; offset < updateList.length; offset += 150) {
    const chunk = updateList.slice(offset, offset + 150);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.last_reinforced,
    ]);
    db.prepare(
      `WITH updates(id, strength, raw_mass, evidence_count, last_reinforced) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_preference_memory
       SET strength = updates.strength,
           raw_mass = updates.raw_mass,
           evidence_count = updates.evidence_count,
           last_reinforced = updates.last_reinforced
       FROM updates
       WHERE user_preference_memory.id = updates.id`,
    ).run(...params);
  }

  return [...reversedFeatureKeys];
}

/** Batch-restore undone preference contributions scaled by age decay from their original timestamps. */
export function restorePreferenceMemoryDeltasBatch(
  events: Array<{ deltas: unknown; timestamp: number }>,
): {
  changedFeatureKeys: string[];
  restoredDeltasByEvent: Array<PreferenceMemoryDelta[] | null>;
} {
  const restoredDeltasByEvent: Array<PreferenceMemoryDelta[] | null> =
    events.map(() => null);
  const parsedEvents: Array<{
    eventIndex: number;
    deltas: PreferenceMemoryDelta[];
    timestamp: number;
  }> = [];
  const candidateIds = new Set<string>();
  const uniqueFeaturePairs = new Map<string, [string, string]>();

  events.forEach((event, eventIndex) => {
    if (!Array.isArray(event.deltas)) return;
    const valid: PreferenceMemoryDelta[] = [];
    for (const item of event.deltas) {
      if (!item || typeof item !== 'object') continue;
      const delta = item as Partial<PreferenceMemoryDelta>;
      if (
        typeof delta.preferenceId !== 'string' ||
        !delta.preferenceId ||
        typeof delta.type !== 'string' ||
        typeof delta.label !== 'string' ||
        (delta.polarity !== 'positive' && delta.polarity !== 'negative') ||
        typeof delta.delta !== 'number' ||
        !Number.isFinite(delta.delta) ||
        delta.delta < 0
      ) {
        continue;
      }
      valid.push({
        preferenceId: delta.preferenceId,
        type: delta.type,
        label: delta.label,
        polarity: delta.polarity,
        delta: delta.delta,
        ...(typeof delta.reversed === 'boolean'
          ? { reversed: delta.reversed }
          : {}),
      });
      candidateIds.add(delta.preferenceId);
      uniqueFeaturePairs.set(`${delta.type}\0${delta.label}`, [
        delta.type,
        delta.label,
      ]);
    }
    restoredDeltasByEvent[eventIndex] = valid.map(
      ({ preferenceId, type, label, polarity, delta: d }) => ({
        preferenceId,
        type,
        label,
        polarity,
        delta: d,
      }),
    );
    if (valid.length > 0) {
      parsedEvents.push({
        eventIndex,
        deltas: valid,
        timestamp: Number(event.timestamp),
      });
    }
  });

  if (!parsedEvents.length) {
    return { changedFeatureKeys: [], restoredDeltasByEvent };
  }

  type RestorablePrefRow = {
    id: string;
    type: string;
    label: string;
    polarity: 'positive' | 'negative';
    strength: number;
    raw_mass: number | null;
    evidence_count: number;
    last_reinforced: number;
    created_at: number;
    isNew: boolean;
    isDirty: boolean;
  };

  const db = getDb();
  const now = Date.now();
  const prefById = new Map<string, RestorablePrefRow>();
  const prefByTriple = new Map<string, RestorablePrefRow>();
  const maxArchivedAtByFeature = new Map<string, number>();
  const userDeletedOriginalIds = new Set<string>();

  const registerRow = (row: {
    id: string;
    type: string;
    label: string;
    polarity: string;
    strength: number;
    raw_mass: number | null;
    evidence_count: number;
    last_reinforced: number;
    created_at: number;
  }) => {
    if (row.polarity !== 'positive' && row.polarity !== 'negative') return;
    let entry = prefById.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        type: row.type,
        label: row.label,
        polarity: row.polarity,
        strength: row.strength,
        raw_mass: row.raw_mass,
        evidence_count: row.evidence_count,
        last_reinforced: row.last_reinforced,
        created_at: row.created_at,
        isNew: false,
        isDirty: false,
      };
      prefById.set(row.id, entry);
    }
    const tripleKey = `${entry.type}\0${entry.label}\0${entry.polarity}`;
    if (!prefByTriple.has(tripleKey)) {
      prefByTriple.set(tripleKey, entry);
    }
  };

  const ids = [...candidateIds];
  for (let offset = 0; offset < ids.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
         FROM user_preference_memory
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as Array<{
      id: string;
      type: string;
      label: string;
      polarity: string;
      strength: number;
      raw_mass: number | null;
      evidence_count: number;
      last_reinforced: number;
      created_at: number;
    }>;
    for (const row of rows) registerRow(row);
  }

  const pairs = [...uniqueFeaturePairs.values()];
  for (let offset = 0; offset < pairs.length; offset += 350) {
    const chunk = pairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
         FROM user_preference_memory
         WHERE (type, label) IN (${placeholders})
         ORDER BY COALESCE(raw_mass, strength) DESC, last_reinforced DESC`,
      )
      .all(...params) as Array<{
      id: string;
      type: string;
      label: string;
      polarity: string;
      strength: number;
      raw_mass: number | null;
      evidence_count: number;
      last_reinforced: number;
      created_at: number;
    }>;
    for (const row of rows) registerRow(row);

    const archivedRows = db
      .prepare(
        `SELECT original_id,
                type,
                label,
                archive_reason,
                archived_at
         FROM user_preference_memory_archive
         WHERE archive_reason IN ('user_deleted', 'reset_training')
           AND (type, label) IN (${placeholders})`,
      )
      .all(...params) as Array<{
      original_id: string;
      type: string;
      label: string;
      archive_reason: string;
      archived_at: number | null;
    }>;
    for (const row of archivedRows) {
      if (row.archive_reason === 'user_deleted' && row.original_id) {
        userDeletedOriginalIds.add(row.original_id);
      }
      const archivedAt = Number(row.archived_at);
      if (Number.isFinite(archivedAt) && archivedAt >= 0) {
        const key = `${row.type}\0${row.label}`;
        const prev = maxArchivedAtByFeature.get(key);
        if (prev === undefined || archivedAt > prev) {
          maxArchivedAtByFeature.set(key, archivedAt);
        }
      }
    }
  }

  const changedFeatureKeys = new Set<string>();
  for (const event of parsedEvents) {
    const decayMultiplier = getDecayMultiplier(event.timestamp, now);
    const updatedDeltas: PreferenceMemoryDelta[] = [];

    for (const delta of event.deltas) {
      if (userDeletedOriginalIds.has(delta.preferenceId)) {
        continue;
      }
      const maxArchivedAt = maxArchivedAtByFeature.get(
        `${delta.type}\0${delta.label}`,
      );
      if (
        maxArchivedAt !== undefined &&
        (!Number.isFinite(event.timestamp) || event.timestamp <= maxArchivedAt)
      ) {
        continue;
      }

      const byId = prefById.get(delta.preferenceId);
      const exactById =
        byId &&
        byId.type === delta.type &&
        byId.label === delta.label &&
        byId.polarity === delta.polarity
          ? byId
          : undefined;

      if (delta.reversed === false) {
        if (exactById) {
          updatedDeltas.push({
            preferenceId: exactById.id,
            type: delta.type,
            label: delta.label,
            polarity: delta.polarity,
            delta: delta.delta,
          });
        }
        continue;
      }

      const scaledDelta = delta.delta * decayMultiplier;
      const tripleKey = `${delta.type}\0${delta.label}\0${delta.polarity}`;
      const existing = exactById ?? prefByTriple.get(tripleKey);

      changedFeatureKeys.add(`${delta.type}|${delta.label}`);
      if (existing) {
        const existingDecay = getDecayMultiplier(existing.last_reinforced, now);
        const { storedStrength, storedMass } = readStoredStrengthAndMass(
          existing.strength,
          existing.raw_mass,
        );
        existing.strength = Math.max(
          0,
          Math.min(1, storedStrength * existingDecay + scaledDelta),
        );
        existing.raw_mass = Math.max(
          0,
          storedMass * existingDecay + scaledDelta,
        );
        existing.evidence_count = (existing.evidence_count || 0) + 1;
        existing.last_reinforced = now;
        existing.isDirty = true;
        updatedDeltas.push({
          preferenceId: existing.id,
          type: delta.type,
          label: delta.label,
          polarity: delta.polarity,
          delta: delta.delta,
        });
      } else {
        const createdAt =
          Number.isFinite(event.timestamp) && event.timestamp > 0
            ? event.timestamp
            : now;
        const restoredId = prefById.has(delta.preferenceId)
          ? crypto.randomUUID()
          : delta.preferenceId;
        const rawMass = Math.max(0, scaledDelta);
        const strength = Math.min(1, rawMass);
        const created: RestorablePrefRow = {
          id: restoredId,
          type: delta.type,
          label: delta.label,
          polarity: delta.polarity,
          strength,
          raw_mass: rawMass,
          evidence_count: 1,
          last_reinforced: now,
          created_at: createdAt,
          isNew: true,
          isDirty: true,
        };
        prefById.set(created.id, created);
        prefByTriple.set(tripleKey, created);
        updatedDeltas.push({
          preferenceId: created.id,
          type: delta.type,
          label: delta.label,
          polarity: delta.polarity,
          delta: delta.delta,
        });
      }
    }
    restoredDeltasByEvent[event.eventIndex] = updatedDeltas;
  }

  const toInsert: RestorablePrefRow[] = [];
  const toUpdate: RestorablePrefRow[] = [];
  for (const entry of prefById.values()) {
    if (!entry.isDirty) continue;
    if (entry.isNew) toInsert.push(entry);
    else toUpdate.push(entry);
  }

  for (let offset = 0; offset < toInsert.length; offset += 80) {
    const chunk = toInsert.slice(offset, offset + 80);
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.label,
      row.type,
      row.polarity,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.last_reinforced,
      '',
      row.created_at,
    ]);
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  }

  for (let offset = 0; offset < toUpdate.length; offset += 150) {
    const chunk = toUpdate.slice(offset, offset + 150);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.last_reinforced,
    ]);
    db.prepare(
      `WITH updates(id, strength, raw_mass, evidence_count, last_reinforced) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_preference_memory
       SET strength = updates.strength,
           raw_mass = updates.raw_mass,
           evidence_count = updates.evidence_count,
           last_reinforced = updates.last_reinforced
       FROM updates
       WHERE user_preference_memory.id = updates.id`,
    ).run(...params);
  }

  return { changedFeatureKeys: [...changedFeatureKeys], restoredDeltasByEvent };
}

function computePreferenceStateFromFeatures(
  features: Feature[],
  resolvedByKey: Map<string, ResolvedNetPreference>,
): PreferenceState {
  if (!features.length || !resolvedByKey.size) {
    return { adjustment: 0, totalNegativeEvidence: 0, matchedFeatures: [] };
  }

  let signal = 0;
  let totalNegativeEvidence = 0;
  const negativeMatchesByKey = new Map<string, MatchedAutoHideFeature>();
  for (const feature of features) {
    if (!feature.weight) continue;
    const key = `${feature.type}|${feature.label}`;
    const item = resolvedByKey.get(key);
    if (!item) continue;
    const weightedImpact = feature.weight * item.signedStrength;
    signal += weightedImpact;
    if (item.signedStrength < 0) {
      const effectiveNegativeEvidence = Math.max(
        0,
        item.negativeDecayedEvidence - item.positiveDecayedEvidence,
      );
      totalNegativeEvidence = Math.max(
        totalNegativeEvidence,
        effectiveNegativeEvidence,
      );
      const contribution = Number(weightedImpact.toFixed(4));
      const existing = negativeMatchesByKey.get(key);
      if (!existing || contribution < existing.contribution) {
        negativeMatchesByKey.set(key, {
          id: item.id,
          type: item.type,
          label: item.label,
          contribution,
        });
      }
    }
  }

  const matchedFeatures = [...negativeMatchesByKey.values()]
    .sort((a, b) => {
      if (a.contribution !== b.contribution) {
        return a.contribution - b.contribution;
      }
      if (a.type !== b.type) return a.type.localeCompare(b.type);
      if (a.label !== b.label) return a.label.localeCompare(b.label);
      return a.id.localeCompare(b.id);
    })
    .slice(0, MAX_PERSISTED_MATCHED_FEATURES);

  const adjustment = Math.max(-25, Math.min(25, Math.round(signal * 8)));
  return { adjustment, totalNegativeEvidence, matchedFeatures };
}

function serializeAutoHideMetadata(
  matchedFeatures?: readonly MatchedAutoHideFeature[],
): string {
  const capped = (matchedFeatures ?? [])
    .slice(0, MAX_PERSISTED_MATCHED_FEATURES)
    .map((feature) => ({
      id: feature.id,
      type: feature.type,
      label: feature.label,
      contribution: Number(feature.contribution.toFixed(4)),
    }));
  return JSON.stringify({
    auto: true,
    reason: 'preference_model',
    matchedFeatures: capped,
  });
}

export function getPreferenceStateForArticle(
  articleId: string,
  options: {
    now?: number;
    db?: Database.Database;
    ignoreBodyContent?: boolean;
  } = {},
): PreferenceState {
  const db = options.db ?? getDb();
  const ctx = getArticleContext(articleId, db);
  if (!ctx) {
    return { adjustment: 0, totalNegativeEvidence: 0, matchedFeatures: [] };
  }

  const now = options.now ?? Date.now();
  const features = extractFeatures(
    options.ignoreBodyContent ? { ...ctx, summary: '', content: '' } : ctx,
  );
  if (!features.length) {
    return { adjustment: 0, totalNegativeEvidence: 0, matchedFeatures: [] };
  }

  const placeholders = features.map(() => '(?, ?)').join(', ');
  const params = features.flatMap((feature) => [feature.type, feature.label]);
  const rows = db
    .prepare(
      `
    SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced
    FROM user_preference_memory
    WHERE (type, label) IN (${placeholders})
  `,
    )
    .all(...params) as PreferenceMemoryInputRow[];

  const resolvedByKey = new Map(
    resolveNetPreferences(rows, { now }).map((item) => [
      `${item.type}|${item.label}`,
      item,
    ]),
  );

  return computePreferenceStateFromFeatures(features, resolvedByKey);
}

const AUTO_HIDE_MIN_NEGATIVE_EVIDENCE = 2.5;

function shouldAutoHideFromPreferenceState(
  prefState: PreferenceState,
): boolean {
  return (
    prefState.adjustment <= -18 &&
    prefState.totalNegativeEvidence >= AUTO_HIDE_MIN_NEGATIVE_EVIDENCE
  );
}

export function isArticleExemptFromAutoHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  const article = db
    .prepare(
      'SELECT read, saved, hidden, rejected, thumbs_up, boosted, thumbs_down, cleared_at FROM articles WHERE id = ?',
    )
    .get(articleId) as
    | {
        read: number;
        saved: number;
        hidden: number;
        rejected: number;
        thumbs_up: number;
        boosted: number;
        thumbs_down: number;
        cleared_at: number | null;
      }
    | undefined;
  if (
    !article ||
    article.read ||
    article.saved ||
    article.hidden ||
    article.rejected ||
    article.thumbs_up ||
    article.boosted ||
    article.thumbs_down ||
    article.cleared_at != null
  ) {
    return true;
  }

  const restoredInteraction = db
    .prepare(
      `SELECT 1 FROM user_interactions
       WHERE article_id = ?
         AND interaction_type IN ('restore', 'unhide', 'unreject', 'boost', 'thumbs_up')
         AND COALESCE(json_extract(
           CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
           '$.undone_at'
         ), 0) = 0
       LIMIT 1`,
    )
    .get(articleId);
  if (restoredInteraction) return true;

  const restoredHistory = db
    .prepare(
      `SELECT 1 FROM article_state_history
       WHERE article_id = ?
         AND action IN ('restore', 'unhide', 'unreject', 'boost', 'thumbs_up')
         AND undone_at IS NULL
       LIMIT 1`,
    )
    .get(articleId);
  return Boolean(restoredHistory);
}

export function applyPreferenceModelToArticle(
  articleId: string,
  options: {
    now?: number;
    db?: Database.Database;
    ignoreBodyContent?: boolean;
  } = {},
): void {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const ignoreBodyContent = Boolean(options.ignoreBodyContent);
  updateHeuristicScore(articleId, { now, db, ignoreBodyContent });
  if (isArticleExemptFromAutoHide(articleId, db)) return;
  const prefState = getPreferenceStateForArticle(articleId, {
    now,
    db,
    ignoreBodyContent,
  });

  if (shouldAutoHideFromPreferenceState(prefState)) {
    const updated = db
      .prepare(
        'UPDATE articles SET hidden = 1, hidden_at = COALESCE(hidden_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0',
      )
      .run(now, now, articleId);
    if (updated.changes > 0) {
      db.prepare(
        `UPDATE user_interactions
         SET metadata = json_set(
           CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
           '$.undone_at',
           ?
         )
         WHERE article_id = ?
           AND interaction_type = 'hide'
           AND COALESCE(
             json_extract(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.auto'
             ),
             0
           ) = 1
           AND COALESCE(
             json_extract(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.reason'
             ),
             ''
           ) != 'preference_model'
           AND COALESCE(
             json_extract(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.undone_at'
             ),
             0
           ) = 0`,
      ).run(now, articleId);
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        crypto.randomUUID(),
        articleId,
        'hide',
        now,
        serializeAutoHideMetadata(prefState.matchedFeatures),
      );
      db.prepare('DELETE FROM ranking_refresh_queue WHERE article_id = ?').run(
        articleId,
      );
    }
  }
}

export type ApplyPreferenceModelBatchOptions = {
  unreadOnlyAutoHide?: boolean;
  db?: Database.Database;
  now?: number;
  skipHeuristicUpdate?: boolean;
  ignoreBodyContentIds?: ReadonlySet<string>;
};

/**
 * Batch-recompute heuristic and combined scores for candidate articles (unless
 * skipHeuristicUpdate is true) and auto-hide unread non-exempt candidates whose
 * preference state crosses the negative threshold. Returns newly auto-hidden IDs.
 */
export function applyPreferenceModelToArticles(
  articleIds: string[],
  options: ApplyPreferenceModelBatchOptions = {},
): Set<string> {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return new Set();

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  if (options.skipHeuristicUpdate) {
    const rows = loadBatchScoringRows(uniqueIds, db);
    if (!rows.length) return new Set();
    const preferenceStates = computePreferenceStatesBatch(
      rows,
      db,
      now,
      options.ignoreBodyContentIds,
    );
    return autoHideScoredArticlesBatch(rows, preferenceStates, db, now);
  }

  const { rows, preferenceStates } = scoreArticlesBatch(
    uniqueIds,
    db,
    now,
    options.ignoreBodyContentIds,
  );
  if (!rows.length) return new Set();

  return autoHideScoredArticlesBatch(
    rows,
    preferenceStates,
    db,
    now,
    options.unreadOnlyAutoHide !== false,
  );
}

/**
 * Evaluate local preference scores and automatic preference hides across all
 * visible articles and saved bookmarks on enabled feeds without row caps.
 */
export function reconcileFeedArticlesPreferences(
  feedIds: string[],
  options: { now?: number; db?: Database.Database } = {},
): { reconciledCount: number; hiddenIds: Set<string> } {
  const uniqueFeedIds = [
    ...new Set(feedIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (!uniqueFeedIds.length) {
    return { reconciledCount: 0, hiddenIds: new Set() };
  }

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  const rows = db
    .prepare(
      `
        SELECT a.id,
               COALESCE(a.read, 0) AS read,
               COALESCE(a.saved, 0) AS saved,
               COALESCE(a.hidden, 0) AS hidden,
               COALESCE(a.rejected, 0) AS rejected,
               COALESCE(a.thumbs_up, 0) AS thumbs_up,
               COALESCE(a.boosted, 0) AS boosted,
               COALESCE(a.thumbs_down, 0) AS thumbs_down,
               a.cleared_at,
               a.jev_score,
               a.title, a.summary, substr(a.content, 1, 8000) AS content,
               substr(a.author, 1, 512) AS author, a.categories,
               CASE WHEN am.analysis_status = 'ready' THEN 1 ELSE 0 END AS has_ai_analysis,
               COALESCE(am.ai_relevance_score, 0) AS ai_relevance_score,
               COALESCE(am.quality_score, 0) AS quality_score,
               COALESCE(am.novelty_score, 0) AS novelty_score,
               COALESCE(am.topics, '[]') AS ai_topics,
               COALESCE(am.entities, '[]') AS ai_entities,
               COALESCE(am.content_type, '') AS ai_content_type,
               COALESCE(am.signals, '[]') AS ai_signals,
               CASE
                 WHEN COALESCE(a.read, 0) = 0
                  AND COALESCE(a.saved, 0) = 0
                  AND ${sqlArticleCrawlUnsettled('a', 'f')}
                 THEN 1 ELSE 0
               END AS crawl_unsettled
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
        WHERE a.feed_id IN (SELECT value FROM json_each(?))
          AND f.enabled = 1
          AND a.cleared_at IS NULL
          AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1)
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
      `,
    )
    .all(JSON.stringify(uniqueFeedIds)) as BatchScoringRow[];

  if (!rows.length) {
    return { reconciledCount: 0, hiddenIds: new Set() };
  }

  const unsettledCrawlIds = new Set<string>();
  for (const row of rows) {
    if (row.crawl_unsettled === 1) {
      unsettledCrawlIds.add(row.id);
    }
  }
  const preferenceStates = scoreLoadedArticlesBatch(
    rows,
    db,
    now,
    unsettledCrawlIds.size > 0 ? unsettledCrawlIds : undefined,
  );
  const hiddenIds = autoHideScoredArticlesBatch(
    rows,
    preferenceStates,
    db,
    now,
  );
  return { reconciledCount: rows.length, hiddenIds };
}

export type ReconcileAutoHiddenResult = {
  unhiddenArticleIds: string[];
  remainingAutoHiddenIds: string[];
};

function getActiveOpenHiddenArticleIds(
  articleIds: string[],
  db: Database.Database = getDb(),
): Set<string> {
  const result = new Set<string>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;
  const safeMeta =
    "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `
        SELECT article_id, interaction_type
        FROM (
          SELECT ui.article_id, ui.interaction_type,
                 ROW_NUMBER() OVER (
                   PARTITION BY ui.article_id
                   ORDER BY ui.timestamp DESC, ui.rowid DESC
                 ) AS rn
          FROM user_interactions ui
          JOIN articles a ON a.id = ui.article_id
          WHERE ui.article_id IN (${chunk.map(() => '?').join(', ')})
            AND COALESCE(a.read, 0) != 0
            AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
            AND (
              ui.interaction_type != 'hide'
              OR (
                COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
                AND COALESCE(json_extract(${safeMeta}, '$.reason'), '') != 'preference_model'
              )
            )
            AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
        )
        WHERE rn = 1
      `,
      )
      .all(...chunk) as Array<{ article_id: string; interaction_type: string }>;
    for (const row of rows) {
      if (row.interaction_type === 'hide') {
        result.add(row.article_id);
      }
    }
  }
  return result;
}

export function reconcileAutoHiddenArticlesWithDetails(options?: {
  featureKeys?: Iterable<string>;
  excludeArticleIds?: Iterable<string>;
  allowUnhide?: boolean;
  skipHeuristicUpdate?: boolean;
  skipScoreUpdate?: boolean;
  skipUnhiddenScoreUpdate?: boolean;
  feedIds?: string[];
  now?: number;
  db?: Database.Database;
}): ReconcileAutoHiddenResult {
  const filterFeatures =
    options?.featureKeys !== undefined ? new Set(options.featureKeys) : null;
  if (filterFeatures && filterFeatures.size === 0) {
    return { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };
  }

  const scopedFeedIds = options?.feedIds
    ? [...new Set(options.feedIds.map((id) => id.trim()).filter(Boolean))]
    : null;
  if (scopedFeedIds && scopedFeedIds.length === 0) {
    return { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };
  }

  const db = options?.db ?? getDb();
  const candidateColumns = `
    a.id,
    COALESCE(a.read, 0) AS read,
    COALESCE(a.saved, 0) AS saved,
    0 AS hidden,
    COALESCE(a.rejected, 0) AS rejected,
    COALESCE(a.thumbs_up, 0) AS thumbs_up,
    COALESCE(a.boosted, 0) AS boosted,
    COALESCE(a.thumbs_down, 0) AS thumbs_down,
    a.cleared_at,
    a.jev_score,
    a.title,
    a.summary,
    substr(a.content, 1, 8000) AS content,
    substr(a.author, 1, 512) AS author,
    a.categories,
    CASE WHEN am.analysis_status = 'ready' THEN 1 ELSE 0 END AS has_ai_analysis,
    COALESCE(am.ai_relevance_score, 0) AS ai_relevance_score,
    COALESCE(am.quality_score, 0) AS quality_score,
    COALESCE(am.novelty_score, 0) AS novelty_score,
    COALESCE(am.topics, '[]') AS ai_topics,
    COALESCE(am.entities, '[]') AS ai_entities,
    COALESCE(am.content_type, '') AS ai_content_type,
    COALESCE(am.signals, '[]') AS ai_signals
  `;
  const autoHideExistsClause = `
        AND EXISTS (
          SELECT 1 FROM user_interactions ui
          WHERE ui.article_id = a.id
            AND ui.interaction_type = 'hide'
            AND COALESCE(
              json_extract(
                CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                '$.auto'
              ),
              0
            ) = 1
            AND json_extract(
              CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
              '$.reason'
            ) = 'preference_model'
            AND COALESCE(
              json_extract(
                CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                '$.undone_at'
              ),
              0
            ) = 0
        )
  `;

  const candidates = (
    scopedFeedIds
      ? db
          .prepare(
            `
            SELECT ${candidateColumns}
            FROM articles a
            JOIN feeds f ON f.id = a.feed_id
            LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
            WHERE a.feed_id IN (SELECT value FROM json_each(?))
              AND f.enabled = 1
              AND a.hidden = 1
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              ${autoHideExistsClause}
          `,
          )
          .all(JSON.stringify(scopedFeedIds))
      : db
          .prepare(
            `
            SELECT ${candidateColumns}
            FROM articles a
            LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
            WHERE a.hidden = 1
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              ${autoHideExistsClause}
          `,
          )
          .all()
  ) as BatchScoringRow[];

  if (!candidates.length) {
    return { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };
  }

  const excludeSet = new Set(options?.excludeArticleIds || []);
  const nonExcluded = candidates.filter((row) => !excludeSet.has(row.id));
  if (!nonExcluded.length) {
    return { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };
  }

  let activeCandidates = nonExcluded;
  if (filterFeatures) {
    activeCandidates = nonExcluded.filter((row) =>
      extractFeatures(row).some((feature) =>
        filterFeatures.has(`${feature.type}|${feature.label}`),
      ),
    );
    if (!activeCandidates.length) {
      return { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };
    }
  }

  const now = options?.now ?? Date.now();
  const allowUnhide = options?.allowUnhide !== false;
  const skipScoreUpdate = Boolean(
    options?.skipScoreUpdate || options?.skipHeuristicUpdate,
  );
  const skipUnhiddenScoreUpdate = Boolean(
    skipScoreUpdate || options?.skipUnhiddenScoreUpdate,
  );
  const activeIds = activeCandidates.map((row) => row.id);
  const prefStates = computePreferenceStatesBatch(activeCandidates, db, now);
  const explicitlyHidden = getExplicitlyHiddenArticleIds(activeIds, db);
  const openHidden = getActiveOpenHiddenArticleIds(activeIds, db);

  const unhiddenRows: BatchScoringRow[] = [];
  const remainingAutoHiddenRows: BatchScoringRow[] = [];
  const idsToRetractModelHide: string[] = [];
  const unreadIdsToRetractStrandedOpenHide: string[] = [];
  const unhiddenArticleIds: string[] = [];
  const remainingAutoHiddenIds: string[] = [];

  for (const row of activeCandidates) {
    const { id, cleared_at } = row;
    const isUnread = Number(row.read) === 0;
    if (isUnread) {
      unreadIdsToRetractStrandedOpenHide.push(id);
    }
    const prefState = prefStates.get(id) || {
      adjustment: 0,
      totalNegativeEvidence: 0,
      matchedFeatures: [],
    };
    const shouldStayModelHidden = shouldAutoHideFromPreferenceState(prefState);
    const isOpenHidden = !isUnread && openHidden.has(id);

    if (cleared_at != null || explicitlyHidden.has(id) || isOpenHidden) {
      if (allowUnhide && !shouldStayModelHidden) {
        idsToRetractModelHide.push(id);
      }
      continue;
    }

    if (!allowUnhide || shouldStayModelHidden) {
      remainingAutoHiddenIds.push(id);
      remainingAutoHiddenRows.push(row);
      continue;
    }

    unhiddenRows.push(row);
    idsToRetractModelHide.push(id);
    unhiddenArticleIds.push(id);
  }

  if (unhiddenRows.length > 0) {
    if (skipUnhiddenScoreUpdate) {
      for (
        let offset = 0;
        offset < unhiddenArticleIds.length;
        offset += SQLITE_IN_CHUNK_SIZE
      ) {
        const chunk = unhiddenArticleIds.slice(
          offset,
          offset + SQLITE_IN_CHUNK_SIZE,
        );
        const placeholders = chunk.map(() => '?').join(', ');
        db.prepare(
          `UPDATE articles
           SET hidden = 0,
               hidden_at = NULL,
               state_version = state_version + 1,
               updated_at = ?
           WHERE id IN (${placeholders})`,
        ).run(now, ...chunk);
      }
    } else {
      const beforeUnhiddenScores = captureEffectiveScores(
        db,
        unhiddenRows.map((row) => row.id),
      );
      const afterUnhiddenScores = new Map<string, number>();
      for (let offset = 0; offset < unhiddenRows.length; offset += 200) {
        const chunk = unhiddenRows.slice(offset, offset + 200);
        const valuesSql = chunk.map(() => '(?, ?, ?)').join(', ');
        const params = chunk.flatMap((row) => {
          const { heuristicScore, combinedScore } = computeBatchArticleScore(
            row,
            prefStates.get(row.id),
            false,
          );
          afterUnhiddenScores.set(
            row.id,
            computeEffectiveArticleScore(heuristicScore, combinedScore),
          );
          return [row.id, heuristicScore, combinedScore];
        });
        db.prepare(
          `WITH recovered(id, heuristic_score, combined_score) AS (
             VALUES ${valuesSql}
           )
           UPDATE articles
           SET hidden = 0,
               hidden_at = NULL,
               heuristic_score = recovered.heuristic_score,
               combined_score = recovered.combined_score,
               state_version = state_version + 1,
               updated_at = ?
           FROM recovered
           WHERE articles.id = recovered.id`,
        ).run(...params, now);
      }
      recordScoreChangesFromBeforeMap(db, beforeUnhiddenScores, {
        now,
        reason: 'preference',
        afterScores: afterUnhiddenScores,
      });
    }
  }

  if (!skipScoreUpdate && remainingAutoHiddenRows.length > 0) {
    const beforeRemainingScores = captureEffectiveScores(
      db,
      remainingAutoHiddenRows.map((row) => row.id),
    );
    const afterRemainingScores = new Map<string, number>();
    for (
      let offset = 0;
      offset < remainingAutoHiddenRows.length;
      offset += 200
    ) {
      const chunk = remainingAutoHiddenRows.slice(offset, offset + 200);
      const valuesSql = chunk.map(() => '(?, ?, ?)').join(', ');
      const params = chunk.flatMap((row) => {
        const { heuristicScore, combinedScore } = computeBatchArticleScore(
          row,
          prefStates.get(row.id),
          false,
        );
        afterRemainingScores.set(
          row.id,
          computeEffectiveArticleScore(heuristicScore, combinedScore),
        );
        return [row.id, heuristicScore, combinedScore];
      });
      db.prepare(
        `WITH scores(id, heuristic_score, combined_score) AS (
           VALUES ${valuesSql}
         )
         UPDATE articles
         SET heuristic_score = scores.heuristic_score,
             combined_score = scores.combined_score
         FROM scores
         WHERE articles.id = scores.id`,
      ).run(...params);
    }
    recordScoreChangesFromBeforeMap(db, beforeRemainingScores, {
      now,
      reason: 'preference',
      afterScores: afterRemainingScores,
    });
  }

  for (
    let offset = 0;
    offset < idsToRetractModelHide.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = idsToRetractModelHide.slice(
      offset,
      offset + SQLITE_IN_CHUNK_SIZE,
    );
    db.prepare(
      `UPDATE user_interactions
       SET metadata = json_set(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.undone_at',
         ?
       )
       WHERE article_id IN (${chunk.map(() => '?').join(', ')})
         AND interaction_type = 'hide'
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.auto'
           ),
           0
         ) = 1
         AND json_extract(
           CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
           '$.reason'
         ) = 'preference_model'
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ),
           0
         ) = 0`,
    ).run(now, ...chunk);
  }

  for (
    let offset = 0;
    offset < unreadIdsToRetractStrandedOpenHide.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = unreadIdsToRetractStrandedOpenHide.slice(
      offset,
      offset + SQLITE_IN_CHUNK_SIZE,
    );
    db.prepare(
      `UPDATE user_interactions
       SET metadata = json_set(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.undone_at',
         ?
       )
       WHERE article_id IN (${chunk.map(() => '?').join(', ')})
         AND interaction_type = 'hide'
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.auto'
           ),
           0
         ) = 1
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.reason'
           ),
           ''
         ) != 'preference_model'
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ),
           0
         ) = 0`,
    ).run(now, ...chunk);
  }

  return { unhiddenArticleIds, remainingAutoHiddenIds };
}

export function reconcileAutoHiddenArticles(
  options: {
    feedIds?: string[];
    excludeArticleIds?: Iterable<string>;
    now?: number;
    db?: Database.Database;
    skipScoreUpdate?: boolean;
    skipHeuristicUpdate?: boolean;
  } = {},
): number {
  const db = options.db ?? getDb();
  const run = () =>
    reconcileAutoHiddenArticlesWithDetails({
      feedIds: options.feedIds,
      excludeArticleIds: options.excludeArticleIds,
      now: options.now,
      db,
      skipScoreUpdate: options.skipScoreUpdate,
      skipHeuristicUpdate: options.skipHeuristicUpdate,
    }).unhiddenArticleIds.length;
  return db.inTransaction ? run() : db.transaction(run).immediate();
}

export type ArticleHideReason =
  'preference_model' | 'manual_hide' | 'rejected' | 'hide_on_open' | 'cleared';

export function getArticleHideReason(
  articleId: string,
  db: Database.Database = getDb(),
): ArticleHideReason | null {
  const article = db
    .prepare(
      'SELECT hidden, rejected, thumbs_down, cleared_at FROM articles WHERE id = ?',
    )
    .get(articleId) as
    | {
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
      }
    | undefined;
  if (!article) return null;
  if (article.rejected || article.thumbs_down) return 'rejected';
  if (!article.hidden) return null;

  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  const explicitRow = db
    .prepare(
      `
      SELECT interaction_type
      FROM user_interactions
      WHERE article_id = ?
        AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND (
          interaction_type != 'hide'
          OR COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 0
        )
        AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
      ORDER BY timestamp DESC, rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as { interaction_type: string } | undefined;
  if (explicitRow?.interaction_type === 'hide') {
    return 'manual_hide';
  }

  if (article.cleared_at !== null && article.cleared_at !== undefined) {
    return 'cleared';
  }

  const latestRow = db
    .prepare(
      `
      SELECT interaction_type,
             COALESCE(json_extract(${safeMeta}, '$.auto'), 0) AS is_auto,
             json_extract(${safeMeta}, '$.reason') AS reason
      FROM user_interactions
      WHERE article_id = ?
        AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
      ORDER BY timestamp DESC, rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    | {
        interaction_type: string;
        is_auto: number;
        reason: string | null;
      }
    | undefined;

  if (!latestRow || latestRow.interaction_type !== 'hide') {
    return 'manual_hide';
  }
  if (latestRow.reason === 'preference_model') {
    return 'preference_model';
  }
  return latestRow.is_auto ? 'hide_on_open' : 'manual_hide';
}

export function getArticleHideReasonsMap(
  articleIds: readonly string[],
  db: Database.Database = getDb(),
): Map<string, ArticleHideReason | null> {
  const result = new Map<string, ArticleHideReason | null>();
  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (!uniqueIds.length) return result;
  if (uniqueIds.length === 1) {
    result.set(uniqueIds[0], getArticleHideReason(uniqueIds[0], db));
    return result;
  }

  const chunkSize = 400;
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  const hiddenRows: Array<{ id: string; cleared_at: number | null }> = [];

  for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
    const chunk = uniqueIds.slice(offset, offset + chunkSize);
    const rows = db
      .prepare(
        `SELECT id, hidden, rejected, thumbs_down, cleared_at
         FROM articles
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as Array<{
      id: string;
      hidden: number;
      rejected: number;
      thumbs_down: number;
      cleared_at: number | null;
    }>;
    for (const row of rows) {
      if (row.rejected || row.thumbs_down) {
        result.set(row.id, 'rejected');
      } else if (!row.hidden) {
        result.set(row.id, null);
      } else {
        hiddenRows.push({ id: row.id, cleared_at: row.cleared_at });
      }
    }
  }

  if (!hiddenRows.length) return result;

  const explicitHideIds = new Set<string>();
  for (let offset = 0; offset < hiddenRows.length; offset += chunkSize) {
    const chunkIds = hiddenRows
      .slice(offset, offset + chunkSize)
      .map((row) => row.id);
    const rows = db
      .prepare(
        `SELECT article_id, interaction_type
         FROM (
           SELECT article_id, interaction_type,
                  ROW_NUMBER() OVER (
                    PARTITION BY article_id
                    ORDER BY timestamp DESC, rowid DESC
                  ) AS rn
           FROM user_interactions
           WHERE article_id IN (${chunkIds.map(() => '?').join(', ')})
             AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
             AND (
               interaction_type != 'hide'
               OR COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 0
             )
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
         )
         WHERE rn = 1`,
      )
      .all(...chunkIds) as Array<{
      article_id: string;
      interaction_type: string;
    }>;
    for (const row of rows) {
      if (row.interaction_type === 'hide') {
        explicitHideIds.add(row.article_id);
      }
    }
  }

  const unresolvedIds: string[] = [];
  for (const row of hiddenRows) {
    if (explicitHideIds.has(row.id)) {
      result.set(row.id, 'manual_hide');
    } else if (row.cleared_at !== null && row.cleared_at !== undefined) {
      result.set(row.id, 'cleared');
    } else {
      unresolvedIds.push(row.id);
    }
  }

  if (!unresolvedIds.length) return result;

  const latestById = new Map<
    string,
    { interaction_type: string; is_auto: number; reason: string | null }
  >();
  for (let offset = 0; offset < unresolvedIds.length; offset += chunkSize) {
    const chunkIds = unresolvedIds.slice(offset, offset + chunkSize);
    const rows = db
      .prepare(
        `SELECT article_id, interaction_type, is_auto, reason
         FROM (
           SELECT article_id,
                  interaction_type,
                  COALESCE(json_extract(${safeMeta}, '$.auto'), 0) AS is_auto,
                  json_extract(${safeMeta}, '$.reason') AS reason,
                  ROW_NUMBER() OVER (
                    PARTITION BY article_id
                    ORDER BY timestamp DESC, rowid DESC
                  ) AS rn
           FROM user_interactions
           WHERE article_id IN (${chunkIds.map(() => '?').join(', ')})
             AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
         )
         WHERE rn = 1`,
      )
      .all(...chunkIds) as Array<{
      article_id: string;
      interaction_type: string;
      is_auto: number;
      reason: string | null;
    }>;
    for (const row of rows) {
      latestById.set(row.article_id, row);
    }
  }

  for (const id of unresolvedIds) {
    const latestRow = latestById.get(id);
    if (!latestRow || latestRow.interaction_type !== 'hide') {
      result.set(id, 'manual_hide');
    } else if (latestRow.reason === 'preference_model') {
      result.set(id, 'preference_model');
    } else {
      result.set(id, latestRow.is_auto ? 'hide_on_open' : 'manual_hide');
    }
  }

  return result;
}

export function getExplicitlyHiddenArticleIds(
  articleIds: readonly string[],
  db: Database.Database = getDb(),
  options?: { excludeTrainingReset?: boolean },
): Set<string> {
  const result = new Set<string>();
  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (!uniqueIds.length) return result;
  const trainingResetClause = options?.excludeTrainingReset
    ? `AND (interaction_type != 'hide' OR COALESCE(json_extract(
              CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
              '$.training_reset_at'
            ), 0) = 0)`
    : '';

  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `
        SELECT article_id, interaction_type
        FROM (
          SELECT article_id, interaction_type,
                 ROW_NUMBER() OVER (
                   PARTITION BY article_id
                   ORDER BY timestamp DESC, rowid DESC
                 ) AS rn
          FROM user_interactions
          WHERE article_id IN (${chunk.map(() => '?').join(', ')})
            AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
            AND (interaction_type != 'hide' OR COALESCE(json_extract(
              CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
              '$.auto'
            ), 0) = 0)
            ${trainingResetClause}
            AND COALESCE(json_extract(
              CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
              '$.undone_at'
            ), 0) = 0
        )
        WHERE rn = 1
      `,
      )
      .all(...chunk) as Array<{ article_id: string; interaction_type: string }>;
    for (const row of rows) {
      if (row.interaction_type === 'hide') {
        result.add(row.article_id);
      }
    }
  }
  return result;
}

export function hasExplicitHide(
  articleId: string,
  db: Database.Database = getDb(),
  options?: { excludeTrainingReset?: boolean },
): boolean {
  const trainingResetClause = options?.excludeTrainingReset
    ? `AND (interaction_type != 'hide' OR COALESCE(json_extract(
          CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
          '$.training_reset_at'
        ), 0) = 0)`
    : '';
  const state = db
    .prepare(
      `
      SELECT interaction_type
      FROM user_interactions
      WHERE article_id = ?
        AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND (interaction_type != 'hide' OR COALESCE(json_extract(
          CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
          '$.auto'
        ), 0) = 0)
        ${trainingResetClause}
        AND COALESCE(json_extract(
          CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
          '$.undone_at'
        ), 0) = 0
      ORDER BY timestamp DESC, rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as { interaction_type: string } | undefined;

  return state?.interaction_type === 'hide';
}

export function getActivelyHiddenArticleIds(
  articleIds: readonly string[],
  db: Database.Database = getDb(),
): Set<string> {
  const result = new Set<string>();
  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (!uniqueIds.length) return result;
  const safeMeta =
    "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `
        SELECT article_id, interaction_type
        FROM (
          SELECT ui.article_id, ui.interaction_type,
                 ROW_NUMBER() OVER (
                   PARTITION BY ui.article_id
                   ORDER BY ui.timestamp DESC, ui.rowid DESC
                 ) AS rn
          FROM user_interactions ui
          WHERE ui.article_id IN (${chunk.map(() => '?').join(', ')})
            AND (
              (
                ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject')
                AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
              )
              OR (
                ui.interaction_type = 'boost'
                AND (
                  COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
                  OR EXISTS (
                    SELECT 1 FROM article_state_history ash
                    WHERE ash.article_id = ui.article_id
                      AND ash.operation_id = json_extract(${safeMeta}, '$.operation_id')
                      AND ash.undone_at IS NULL
                  )
                )
              )
            )
        )
        WHERE rn = 1
      `,
      )
      .all(...chunk) as Array<{ article_id: string; interaction_type: string }>;
    for (const row of rows) {
      if (row.interaction_type === 'hide') {
        result.add(row.article_id);
      }
    }
  }
  return result;
}

export function hasActiveHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  const safeMeta =
    "CASE WHEN json_valid(ui.metadata) THEN metadata ELSE '{}' END";
  const state = db
    .prepare(
      `
      SELECT ui.interaction_type
      FROM user_interactions ui
      WHERE ui.article_id = ?
        AND (
          (
            ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject')
            AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
          )
          OR (
            ui.interaction_type = 'boost'
            AND (
              COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
              OR EXISTS (
                SELECT 1 FROM article_state_history ash
                WHERE ash.article_id = ui.article_id
                  AND ash.operation_id = json_extract(${safeMeta}, '$.operation_id')
                  AND ash.undone_at IS NULL
              )
            )
          )
        )
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as { interaction_type: string } | undefined;

  return state?.interaction_type === 'hide';
}

export function calculateHeuristicScoresForArticles(
  articleIds: string[],
  options: {
    interactionsCleared?: boolean;
    now?: number;
    db?: Database.Database;
  } = {},
): Map<string, number> {
  const scores = new Map<string, number>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return scores;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const prefRows = db
    .prepare(
      `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced
       FROM user_preference_memory
       WHERE evidence_count > 0`,
    )
    .all() as PreferenceMemoryInputRow[];

  const resolvedByKey = new Map(
    resolveNetPreferences(prefRows, { now }).map((item) => [
      `${item.type}|${item.label}`,
      item,
    ]),
  );

  const explicitHides = options.interactionsCleared
    ? new Set<string>()
    : getExplicitlyHiddenArticleIds(uniqueIds, db, {
        excludeTrainingReset: true,
      });

  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const ids = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    if (resolvedByKey.size > 0) {
      const rows = db
        .prepare(
          `SELECT a.id, a.read, a.saved, a.thumbs_up, a.thumbs_down,
                  a.title, a.summary, substr(a.content, 1, 8000) AS content,
                  substr(a.author, 1, 512) AS author, a.categories,
                  COALESCE(am.topics, '[]') AS ai_topics,
                  COALESCE(am.entities, '[]') AS ai_entities,
                  COALESCE(am.content_type, '') AS ai_content_type,
                  COALESCE(am.signals, '[]') AS ai_signals
           FROM articles a
           LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
           WHERE a.id IN (${ids.map(() => '?').join(', ')})`,
        )
        .all(...ids) as Array<
        ArticleContext & {
          read: number;
          saved: number;
          thumbs_up: number;
          thumbs_down: number;
        }
      >;

      for (const row of rows) {
        const features = extractFeatures(row);
        const preferenceState = computePreferenceStateFromFeatures(
          features,
          resolvedByKey,
        );
        const score =
          50 +
          (row.read ? 2 : 0) +
          (row.saved ? 10 : 0) +
          (row.thumbs_up ? 25 : 0) -
          (row.thumbs_down ? 20 : 0) -
          (explicitHides.has(row.id) ? 10 : 0) +
          preferenceState.adjustment;
        scores.set(row.id, Math.max(0, Math.min(100, score)));
      }
    } else {
      const rows = db
        .prepare(
          `SELECT id, read, saved, thumbs_up, thumbs_down
           FROM articles
           WHERE id IN (${ids.map(() => '?').join(', ')})`,
        )
        .all(...ids) as Array<{
        id: string;
        read: number;
        saved: number;
        thumbs_up: number;
        thumbs_down: number;
      }>;
      for (const row of rows) {
        const score =
          50 +
          (row.read ? 2 : 0) +
          (row.saved ? 10 : 0) +
          (row.thumbs_up ? 25 : 0) -
          (row.thumbs_down ? 20 : 0) -
          (explicitHides.has(row.id) ? 10 : 0);
        scores.set(row.id, Math.max(0, Math.min(100, score)));
      }
    }
  }

  return scores;
}

export function calculateHeuristicScore(
  articleId: string,
  options: {
    now?: number;
    db?: Database.Database;
    ignoreBodyContent?: boolean;
  } = {},
): number {
  const db = options.db ?? getDb();
  const article = db
    .prepare(
      'SELECT read, saved, thumbs_up, thumbs_down FROM articles WHERE id = ?',
    )
    .get(articleId) as
    | {
        read: number;
        saved: number;
        thumbs_up: number;
        thumbs_down: number;
      }
    | undefined;

  if (!article) return 50;

  const preferenceState = getPreferenceStateForArticle(articleId, options);
  const score =
    50 +
    (article.read ? 2 : 0) +
    (article.saved ? 10 : 0) +
    (article.thumbs_up ? 25 : 0) -
    (article.thumbs_down ? 20 : 0) -
    (hasExplicitHide(articleId, db, { excludeTrainingReset: true }) ? 10 : 0) +
    preferenceState.adjustment;

  return Math.max(0, Math.min(100, score));
}

export function updateHeuristicScore(
  articleId: string,
  options: {
    now?: number;
    db?: Database.Database;
    ignoreBodyContent?: boolean;
  } = {},
): void {
  const db = options.db ?? getDb();
  const beforeScores = captureEffectiveScores(db, [articleId]);
  const score = calculateHeuristicScore(articleId, options);
  db.prepare('UPDATE articles SET heuristic_score = ? WHERE id = ?').run(
    score,
    articleId,
  );
  const combined = withScoreHistorySuppressed(() =>
    refreshCombinedScore(articleId, db),
  );
  recordScoreChangesFromBeforeMap(db, beforeScores, {
    now: options.now,
    afterScores: new Map([
      [articleId, computeEffectiveArticleScore(score, combined)],
    ]),
  });
}

type BatchScoringRow = ArticleContext & {
  read: number;
  saved: number;
  hidden: number;
  rejected: number;
  thumbs_up: number;
  boosted: number;
  thumbs_down: number;
  cleared_at: number | null;
  jev_score: number | null;
  has_ai_analysis: number;
  ai_relevance_score: number;
  quality_score: number;
  novelty_score: number;
  crawl_unsettled?: number;
};

function computePreferenceStatesBatch(
  contexts: ArticleContext[],
  db: Database.Database,
  now: number,
  ignoreBodyContentIds?: ReadonlySet<string>,
): Map<string, PreferenceState> {
  const preferenceStates = new Map<string, PreferenceState>();
  if (!contexts.length) return preferenceStates;

  const featuresByArticle = new Map<string, Feature[]>();
  const uniqueFeaturePairs = new Map<string, [string, string]>();
  for (const ctx of contexts) {
    const features = extractFeatures(
      ignoreBodyContentIds?.has(ctx.id)
        ? { ...ctx, summary: '', content: '' }
        : ctx,
    );
    featuresByArticle.set(ctx.id, features);
    for (const feature of features) {
      uniqueFeaturePairs.set(`${feature.type}|${feature.label}`, [
        feature.type,
        feature.label,
      ]);
    }
  }

  const allPrefRows: PreferenceMemoryInputRow[] = [];
  const pairs = [...uniqueFeaturePairs.values()];
  for (let offset = 0; offset < pairs.length; offset += 350) {
    const chunk = pairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const prefRows = db
      .prepare(
        `
        SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced
        FROM user_preference_memory
        WHERE (type, label) IN (${placeholders})
      `,
      )
      .all(...params) as PreferenceMemoryInputRow[];
    allPrefRows.push(...prefRows);
  }
  const resolvedByKey = new Map(
    resolveNetPreferences(allPrefRows, { now }).map((item) => [
      `${item.type}|${item.label}`,
      item,
    ]),
  );

  for (const ctx of contexts) {
    const features = featuresByArticle.get(ctx.id) || [];
    preferenceStates.set(
      ctx.id,
      computePreferenceStateFromFeatures(features, resolvedByKey),
    );
  }

  return preferenceStates;
}

function computeBatchArticleScore(
  row: BatchScoringRow,
  preferenceState: PreferenceState | undefined,
  isExplicitlyHidden: boolean,
): { heuristicScore: number; combinedScore: number | null } {
  const adjustment = preferenceState?.adjustment ?? 0;
  const heuristicScore = Math.max(
    0,
    Math.min(
      100,
      50 +
        (row.read ? 2 : 0) +
        (row.saved ? 10 : 0) +
        (row.thumbs_up ? 25 : 0) -
        (row.thumbs_down ? 20 : 0) -
        (isExplicitlyHidden ? 10 : 0) +
        adjustment,
    ),
  );
  const aiComposite =
    Number(row.ai_relevance_score || 0) * 0.7 +
    Number(row.quality_score || 0) * 0.2 +
    Number(row.novelty_score || 0) * 0.1;
  const combinedScore = calculateCombinedScore({
    heuristic: heuristicScore,
    aiComposite,
    jevScore:
      row.jev_score == null || !Number.isFinite(Number(row.jev_score))
        ? null
        : Number(row.jev_score),
    hasAiAnalysis: row.has_ai_analysis === 1,
  });
  return { heuristicScore, combinedScore };
}

function scoreLoadedArticlesBatch(
  rows: BatchScoringRow[],
  db: Database.Database,
  now: number,
  ignoreBodyContentIds?: ReadonlySet<string>,
): Map<string, PreferenceState> {
  if (!rows.length) return new Map();

  const explicitlyHidden = getExplicitlyHiddenArticleIds(
    rows.map((row) => row.id),
    db,
    { excludeTrainingReset: true },
  );
  const preferenceStates = computePreferenceStatesBatch(
    rows,
    db,
    now,
    ignoreBodyContentIds,
  );

  const beforeScores = captureEffectiveScores(
    db,
    rows.map((row) => row.id),
  );
  const afterScores = new Map<string, number>();
  const updates: Array<{
    id: string;
    heuristicScore: number;
    combinedScore: number | null;
  }> = [];
  for (const row of rows) {
    const { heuristicScore, combinedScore } = computeBatchArticleScore(
      row,
      preferenceStates.get(row.id),
      explicitlyHidden.has(row.id),
    );
    afterScores.set(
      row.id,
      computeEffectiveArticleScore(heuristicScore, combinedScore),
    );
    updates.push({ id: row.id, heuristicScore, combinedScore });
  }

  for (let offset = 0; offset < updates.length; offset += 200) {
    const chunk = updates.slice(offset, offset + 200);
    const valuesSql = chunk.map(() => '(?, ?, ?)').join(', ');
    const params = chunk.flatMap((u) => [
      u.id,
      u.heuristicScore,
      u.combinedScore,
    ]);
    db.prepare(
      `WITH scores(id, heuristic_score, combined_score) AS (
         VALUES ${valuesSql}
       )
       UPDATE articles
       SET heuristic_score = scores.heuristic_score,
           combined_score = scores.combined_score
       FROM scores
       WHERE articles.id = scores.id`,
    ).run(...params);
  }
  recordScoreChangesFromBeforeMap(db, beforeScores, { now, afterScores });

  return preferenceStates;
}

function autoHideScoredArticlesBatch(
  rows: BatchScoringRow[],
  preferenceStates: Map<string, PreferenceState>,
  db: Database.Database,
  now: number,
  unreadOnly = true,
): Set<string> {
  const hiddenIds = new Set<string>();
  const autoHideCandidates: string[] = [];
  for (const row of rows) {
    if (
      (unreadOnly && row.read) ||
      row.saved ||
      row.hidden ||
      row.rejected ||
      row.thumbs_up ||
      row.boosted ||
      row.thumbs_down ||
      row.cleared_at != null
    ) {
      continue;
    }
    const prefState = preferenceStates.get(row.id);
    if (prefState && shouldAutoHideFromPreferenceState(prefState)) {
      autoHideCandidates.push(row.id);
    }
  }

  if (!autoHideCandidates.length) return hiddenIds;

  const exemptIds = new Set<string>();
  for (
    let offset = 0;
    offset < autoHideCandidates.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = autoHideCandidates.slice(
      offset,
      offset + SQLITE_IN_CHUNK_SIZE,
    );
    const placeholders = chunk.map(() => '?').join(', ');

    const restoredInteractions = db
      .prepare(
        `SELECT DISTINCT article_id
         FROM user_interactions
         WHERE article_id IN (${placeholders})
           AND interaction_type IN ('restore', 'unhide', 'unreject', 'boost', 'thumbs_up')
           AND COALESCE(json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ), 0) = 0`,
      )
      .all(...chunk) as Array<{ article_id: string }>;
    for (const row of restoredInteractions) {
      exemptIds.add(row.article_id);
    }

    const restoredHistory = db
      .prepare(
        `SELECT DISTINCT article_id
         FROM article_state_history
         WHERE article_id IN (${placeholders})
           AND action IN ('restore', 'unhide', 'unreject', 'boost', 'thumbs_up')
           AND undone_at IS NULL`,
      )
      .all(...chunk) as Array<{ article_id: string }>;
    for (const row of restoredHistory) {
      exemptIds.add(row.article_id);
    }
  }

  const idsToHide = autoHideCandidates.filter((id) => !exemptIds.has(id));
  if (!idsToHide.length) return hiddenIds;

  const newlyHiddenIds: string[] = [];
  for (
    let offset = 0;
    offset < idsToHide.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = idsToHide.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const updatedRows = db
      .prepare(
        `UPDATE articles
         SET hidden = 1,
             hidden_at = COALESCE(hidden_at, ?),
             state_version = state_version + 1,
             updated_at = ?
         WHERE id IN (${chunk.map(() => '?').join(', ')})
           AND hidden = 0
         RETURNING id`,
      )
      .all(now, now, ...chunk) as Array<{ id: string }>;
    for (const row of updatedRows) {
      newlyHiddenIds.push(row.id);
      hiddenIds.add(row.id);
    }
  }

  const unreadRowIds = new Set(
    rows.filter((row) => Number(row.read) === 0).map((row) => row.id),
  );
  const newlyHiddenUnreadIds = newlyHiddenIds.filter((id) =>
    unreadRowIds.has(id),
  );
  for (
    let offset = 0;
    offset < newlyHiddenUnreadIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = newlyHiddenUnreadIds.slice(
      offset,
      offset + SQLITE_IN_CHUNK_SIZE,
    );
    db.prepare(
      `UPDATE user_interactions
       SET metadata = json_set(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.undone_at',
         ?
       )
       WHERE article_id IN (${chunk.map(() => '?').join(', ')})
         AND interaction_type = 'hide'
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.auto'
           ),
           0
         ) = 1
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.reason'
           ),
           ''
         ) != 'preference_model'
         AND COALESCE(
           json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ),
           0
         ) = 0`,
    ).run(now, ...chunk);
  }

  for (let offset = 0; offset < newlyHiddenIds.length; offset += 150) {
    const chunk = newlyHiddenIds.slice(offset, offset + 150);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((articleId) => [
      crypto.randomUUID(),
      articleId,
      'hide',
      now,
      serializeAutoHideMetadata(
        preferenceStates.get(articleId)?.matchedFeatures,
      ),
    ]);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ${valuesSql}`,
    ).run(...params);
  }

  for (
    let offset = 0;
    offset < newlyHiddenIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = newlyHiddenIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    db.prepare(
      `DELETE FROM ranking_refresh_queue WHERE article_id IN (${chunk.map(() => '?').join(', ')})`,
    ).run(...chunk);
  }

  return hiddenIds;
}

function loadBatchScoringRows(
  uniqueIds: string[],
  db: Database.Database,
): BatchScoringRow[] {
  const rows: BatchScoringRow[] = [];
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const chunkRows = db
      .prepare(
        `
        SELECT a.id, a.read, a.saved, COALESCE(a.hidden, 0) AS hidden,
               COALESCE(a.rejected, 0) AS rejected, a.thumbs_up,
               COALESCE(a.boosted, 0) AS boosted, a.thumbs_down,
               a.cleared_at,
               a.jev_score, a.title, a.summary, substr(a.content, 1, 8000) AS content,
               substr(a.author, 1, 512) AS author, a.categories,
               CASE WHEN am.analysis_status = 'ready' THEN 1 ELSE 0 END AS has_ai_analysis,
               COALESCE(am.ai_relevance_score, 0) AS ai_relevance_score,
               COALESCE(am.quality_score, 0) AS quality_score,
               COALESCE(am.novelty_score, 0) AS novelty_score,
               COALESCE(am.topics, '[]') AS ai_topics,
               COALESCE(am.entities, '[]') AS ai_entities,
               COALESCE(am.content_type, '') AS ai_content_type,
               COALESCE(am.signals, '[]') AS ai_signals
        FROM articles a
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
        WHERE a.id IN (${chunk.map(() => '?').join(', ')})
      `,
      )
      .all(...chunk) as BatchScoringRow[];
    rows.push(...chunkRows);
  }
  return rows;
}

function scoreArticlesBatch(
  uniqueIds: string[],
  db: Database.Database,
  now: number,
  ignoreBodyContentIds?: ReadonlySet<string>,
): {
  rows: BatchScoringRow[];
  preferenceStates: Map<string, PreferenceState>;
} {
  const rows = loadBatchScoringRows(uniqueIds, db);
  if (!rows.length) return { rows, preferenceStates: new Map() };

  const preferenceStates = scoreLoadedArticlesBatch(
    rows,
    db,
    now,
    ignoreBodyContentIds,
  );
  return { rows, preferenceStates };
}

/** Batch-recompute heuristic_score and combined_score for a set of articles. */
export function updateHeuristicScores(
  articleIds: string[],
  dbOrOptions?: Database.Database | { now?: number; db?: Database.Database },
): void {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return;
  const options =
    dbOrOptions && 'prepare' in dbOrOptions
      ? { db: dbOrOptions }
      : (dbOrOptions ?? {});
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  if (uniqueIds.length === 1) {
    updateHeuristicScore(uniqueIds[0], { now, db });
    return;
  }

  scoreArticlesBatch(uniqueIds, db, now);
}

export function rebuildArticleHeuristicScores(): number {
  const db = getDb();
  const articleIds = db.prepare('SELECT id FROM articles').all() as Array<{
    id: string;
  }>;
  const run = () => {
    updateHeuristicScores(articleIds.map((article) => article.id));
  };
  if (db.inTransaction) {
    run();
  } else {
    db.transaction(run).immediate();
  }
  return articleIds.length;
}

function parsePersistedMatchedFeatures(
  rawMetadata: string | null | undefined,
): MatchedAutoHideFeature[] | null {
  if (!rawMetadata) return null;
  try {
    const parsed = JSON.parse(rawMetadata) as { matchedFeatures?: unknown };
    if (!Array.isArray(parsed.matchedFeatures)) return null;
    const valid: MatchedAutoHideFeature[] = [];
    for (const item of parsed.matchedFeatures) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Record<string, unknown>;
      const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
      const type =
        typeof candidate.type === 'string' ? candidate.type.trim() : '';
      const label =
        typeof candidate.label === 'string' ? candidate.label.trim() : '';
      const contribution =
        typeof candidate.contribution === 'number' &&
        Number.isFinite(candidate.contribution)
          ? candidate.contribution
          : NaN;
      if (!id || !type || !label || !Number.isFinite(contribution)) continue;
      valid.push({ id, type, label, contribution });
      if (valid.length >= MAX_PERSISTED_MATCHED_FEATURES) break;
    }
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

/**
 * Resolve triggering negative preference attribution for preference_model
 * auto-hidden articles. Uses persisted `matchedFeatures` from the latest
 * active hide interaction when present, and falls back to live feature
 * matching against active negative preferences for legacy rows.
 */
export function resolveAutoHideAttributionForArticles(
  db: Database.Database,
  articleIds: readonly string[],
  options: { now?: number } = {},
): Map<string, AutoHideAttributionFeature[]> {
  const result = new Map<string, AutoHideAttributionFeature[]>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;

  const now = options.now ?? Date.now();
  const prefRows = db
    .prepare(
      `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced
       FROM user_preference_memory`,
    )
    .all() as PreferenceMemoryInputRow[];
  const resolvedByKey = new Map<string, ResolvedNetPreference>(
    resolveNetPreferences(prefRows, { now }).map((item) => [
      `${item.type}|${item.label}`,
      item,
    ]),
  );

  const metadataByArticleId = new Map<string, string | null>();
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT article_id, metadata
         FROM (
           SELECT ui.article_id,
                  ui.metadata,
                  ROW_NUMBER() OVER (
                    PARTITION BY ui.article_id
                    ORDER BY ui.timestamp DESC, ui.rowid DESC
                  ) AS rn
           FROM user_interactions ui
           WHERE ui.article_id IN (${placeholders})
             AND ui.interaction_type = 'hide'
             AND COALESCE(
               json_extract(
                 CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                 '$.auto'
               ),
               0
             ) = 1
             AND json_extract(
               CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
               '$.reason'
             ) = 'preference_model'
             AND COALESCE(
               json_extract(
                 CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                 '$.undone_at'
               ),
               0
             ) = 0
         )
         WHERE rn = 1`,
      )
      .all(...chunk) as Array<{ article_id: string; metadata: string | null }>;
    for (const row of rows) {
      metadataByArticleId.set(row.article_id, row.metadata);
    }
  }

  const fallbackIds: string[] = [];
  for (const articleId of uniqueIds) {
    const persisted = parsePersistedMatchedFeatures(
      metadataByArticleId.get(articleId),
    );
    if (persisted) {
      result.set(
        articleId,
        persisted.map((feature) => {
          const activePref = resolvedByKey.get(
            `${feature.type}|${feature.label}`,
          );
          const isActive = Boolean(activePref && activePref.signedStrength < 0);
          return {
            id: isActive && activePref ? activePref.id : feature.id,
            type: feature.type,
            label: feature.label,
            contribution: feature.contribution,
            active: isActive,
          };
        }),
      );
    } else {
      fallbackIds.push(articleId);
    }
  }

  if (fallbackIds.length > 0 && resolvedByKey.size > 0) {
    const batchRows = loadBatchScoringRows(fallbackIds, db);
    for (const row of batchRows) {
      const features = extractFeatures({
        id: row.id,
        title: row.title || '',
        summary: row.summary || '',
        content: row.content || '',
        author: row.author || '',
        categories: row.categories || '[]',
        ai_topics: row.ai_topics || '[]',
        ai_entities: row.ai_entities || '[]',
        ai_content_type: row.ai_content_type || '',
        ai_signals: row.ai_signals || '[]',
      });
      const prefState = computePreferenceStateFromFeatures(
        features,
        resolvedByKey,
      );
      if (prefState.matchedFeatures.length > 0) {
        result.set(
          row.id,
          prefState.matchedFeatures.map((feature) => ({
            ...feature,
            active: true,
          })),
        );
      }
    }
  }

  return result;
}
