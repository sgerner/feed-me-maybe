import type { ArticleRankingReasons } from '#lib/article-ranking-reasons.ts';
import { publicationFreshness } from '#lib/publication-freshness.ts';
import { isArticleSnoozed } from '#lib/article-snooze.ts';
import {
  buildReadingInterests,
  readingInterestAdjustment,
  type ReadingInterests,
} from '#lib/server/reading-interests.ts';
import type Database from 'better-sqlite3';
import { ACTIVE_PREFERENCE_HIDE } from '#lib/server/db/preference-hide.ts';
import { getDb } from '#lib/server/db/index.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import crypto from 'node:crypto';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import {
  normalizeToken,
  preferenceTerms,
} from '#lib/server/preference-terms.ts';
import {
  calculateCombinedScore,
  refreshCombinedScore,
} from '#lib/server/scoring.ts';
import { sqlArticleCrawlUnsettled } from '#lib/server/feed/enrichment-sql.ts';
import {
  MAX_PERSISTED_MATCHED_FEATURES,
  formatPreferenceLabel,
  formatPreferenceType,
  type AutoHideAttributionFeature,
  type MatchedAutoHideFeature,
} from '#lib/utils/preference-format.ts';
import {
  captureEffectiveScores,
  computeEffectiveArticleScore,
  recordScoreChangesFromBeforeMap,
  withScoreHistorySuppressed,
  withScoreMutationContext,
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
  shouldAutoHide: boolean;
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
export const DECAY_HALF_LIFE_DAYS = 45;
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

// Words such as "watch" and "review" often describe the subject of a story.
// Only transfer a format preference from an editorial label or a clear heading.
// Keep the exporter in scripts/export-decision-cohort.py in sync.
function editorialFormat(text: string): string | undefined {
  if (
    /^podcast(?:\s*[:|–—]| - )|\[podcast\]|\(podcast\)|^episode #?\d+\b/.test(
      text,
    )
  ) {
    return 'podcast';
  }
  if (
    /^(?:video|watch(?: live)?|live ?stream)(?:\s*[:|–—]| - )|\[video\]|\(video\)/.test(
      text,
    )
  ) {
    return 'video';
  }
  if (
    /^(?:review|preview|first look|hands[- ]on)(?:\s*[:|–—]| - )|\[review\]|\(review\)|^hands[- ]on with\b|^first look at\b/.test(
      text,
    )
  ) {
    return 'review';
  }
}

// Try the priority rules separately only if the text contains a format cue.
// A long ordinary news story otherwise takes a full pass for each pattern.
const BODY_FORMATS: [string, RegExp][] = [
  ['tutorial', /\b(?:tutorial|guide|how to|walkthrough|explainer)\b/],
  ['release_note', /\b(?:release notes?|changelog|what'?s new|version \d+)\b/],
  ['interview', /\b(?:interview|q&a|questions and answers)\b/],
  [
    'announcement',
    /\b(?:announcement|announces?|launches?|introduces?|debuts?)\b/,
  ],
  ['analysis', /\b(?:analysis|deep dive|explainer)\b/],
  ['opinion', /\b(?:opinion|editorial|guest essay)\b/],
];
const HAS_BODY_FORMAT = new RegExp(
  BODY_FORMATS.map(([, pattern]) => pattern.source).join('|'),
);

function detectContentType(
  title: string,
  summary: string,
  content: string,
): string {
  const headline = stripHtml(title.slice(0, 4096)).toLowerCase();
  const lead = stripHtml(summary.slice(0, 8000)).toLowerCase();
  const body = stripHtml(content.slice(0, 8000)).toLowerCase();
  const blob = [headline, lead, body].join(' ');
  if (
    /\bobituary\b|\bobit\b|\bin memoriam\b|\bpassed away\b|\bdied at\b|\bdeath of\b/.test(
      blob,
    )
  ) {
    return 'obituary';
  }
  const format = editorialFormat(headline) ?? editorialFormat(lead);
  if (format) return format;
  if (HAS_BODY_FORMAT.test(blob)) {
    for (const [name, pattern] of BODY_FORMATS) {
      if (pattern.test(blob)) return name;
    }
  }
  return 'news';
}

/**
 * Pass `wantedKeys` when only matching `type|label` keys against that set: content-type detection
 * scans the article body, so it is skipped when no wanted key could come from it.
 */
function extractFeatures(
  ctx: ArticleContext,
  wantedKeys?: ReadonlySet<string>,
): Feature[] {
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

  const needsContentType =
    !wantedKeys ||
    [...wantedKeys].some(
      (key) =>
        key.startsWith('content_type|') || key.startsWith('negative_filter|'),
    );
  const contentType = needsContentType
    ? normalizeToken(ctx.ai_content_type || '') ||
      detectContentType(title, summary, content)
    : '';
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
  const tokens = preferenceTerms(title, TITLE_PHRASE_LIMIT);

  // Single tokens
  for (const token of tokens) {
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
  evidence_mass?: number | null | undefined;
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
  evidence_mass?: number | null | undefined;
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

// Each decision contributes one unit at its original timestamp, independent of
// its strength. Legacy rows only know the raw count at last_reinforced.
export function readStoredEvidenceMass(
  count: number,
  mass: number | null | undefined,
): number {
  const value = mass ?? count;
  return Number.isFinite(value) ? Math.max(0, Math.min(count, value)) : 0;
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
    const decayedEvidence =
      readStoredEvidenceMass(evidence, row.evidence_mass) * decayMultiplier;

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
    const decayedEvidence =
      readStoredEvidenceMass(evidence, row.evidence_mass) * decayMultiplier;

    validRows.push({
      id: rowId,
      type: normalized.type,
      label: normalized.label,
      polarity,
      strength: row.strength,
      raw_mass: row.raw_mass,
      evidence_count: evidence,
      evidence_mass: row.evidence_mass,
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

type PreferenceRow = {
  id: string;
  type: string;
  label: string;
  polarity: string;
  strength: number;
  raw_mass: number | null;
  evidence_count: number;
  evidence_mass: number | null;
  last_reinforced: number;
};

type StoredPrefRow = PreferenceRow & { created_at: number };

type MutablePrefRow = StoredPrefRow & {
  isNew: boolean;
  isDirty: boolean;
};

/** Batch preference memory updates across multiple article interactions. */
export function updatePreferenceMemoryFromInteractions(
  items: Array<{ articleId: string; type: InteractionType }>,
  now = Date.now(),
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

  const db = getDb();
  const pairs = [...uniqueFeaturePairs.values()];
  const prefByTriple = new Map<string, MutablePrefRow>();

  for (let offset = 0; offset < pairs.length; offset += 350) {
    const chunk = pairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced, created_at
         FROM user_preference_memory
         WHERE (type, label) IN (${placeholders})
         ORDER BY COALESCE(raw_mass, strength) DESC, last_reinforced DESC`,
      )
      .all(...params) as StoredPrefRow[];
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
      existing.evidence_mass =
        readStoredEvidenceMass(
          existing.evidence_count,
          existing.evidence_mass,
        ) *
          decayMultiplier +
        1;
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
      evidence_mass: 1,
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

  writePreferenceRows(db, prefByTriple.values());
  return { changedFeatureKeys: [...changedFeatureKeys], deltasByItem };
}

function writePreferenceRows(
  db: Database.Database,
  rows: Iterable<MutablePrefRow>,
): void {
  const toInsert: MutablePrefRow[] = [];
  const toUpdate: MutablePrefRow[] = [];
  for (const entry of rows) {
    if (!entry.isDirty) continue;
    if (entry.isNew) toInsert.push(entry);
    else toUpdate.push(entry);
  }

  for (let offset = 0; offset < toInsert.length; offset += 80) {
    const chunk = toInsert.slice(offset, offset + 80);
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.label,
      row.type,
      row.polarity,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.evidence_mass,
      row.last_reinforced,
      '',
      row.created_at,
    ]);
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced, explanation, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  }

  updatePreferenceRows(db, toUpdate);
}

function updatePreferenceRows(
  db: Database.Database,
  toUpdate: PreferenceRow[],
): void {
  for (let offset = 0; offset < toUpdate.length; offset += 150) {
    const chunk = toUpdate.slice(offset, offset + 150);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.strength,
      row.raw_mass,
      row.evidence_count,
      row.evidence_mass,
      row.last_reinforced,
    ]);
    db.prepare(
      `WITH updates(id, strength, raw_mass, evidence_count, evidence_mass, last_reinforced) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_preference_memory
       SET strength = updates.strength,
           raw_mass = updates.raw_mass,
           evidence_count = updates.evidence_count,
           evidence_mass = updates.evidence_mass,
           last_reinforced = updates.last_reinforced
       FROM updates
       WHERE user_preference_memory.id = updates.id`,
    ).run(...params);
  }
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
  const existingById = new Map<string, PreferenceRow>();

  for (let offset = 0; offset < ids.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced
         FROM user_preference_memory
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as PreferenceRow[];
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
        existing.evidence_mass = Math.max(
          0,
          Math.min(
            remainingEvidence,
            readStoredEvidenceMass(
              existing.evidence_count,
              existing.evidence_mass,
            ) *
              decayMultiplier -
              decayFactor,
          ),
        );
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
  updatePreferenceRows(db, updateList);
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

  const db = getDb();
  const now = Date.now();
  const prefById = new Map<string, MutablePrefRow>();
  const prefByTriple = new Map<string, MutablePrefRow>();
  const maxArchivedAtByFeature = new Map<string, number>();
  const userDeletedOriginalIds = new Set<string>();

  const registerRow = (row: StoredPrefRow) => {
    if (row.polarity !== 'positive' && row.polarity !== 'negative') return;
    let entry = prefById.get(row.id);
    if (!entry) {
      entry = {
        ...row,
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
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced, created_at
         FROM user_preference_memory
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as StoredPrefRow[];
    for (const row of rows) registerRow(row);
  }

  const pairs = [...uniqueFeaturePairs.values()];
  for (let offset = 0; offset < pairs.length; offset += 350) {
    const chunk = pairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const rows = db
      .prepare(
        `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced, created_at
         FROM user_preference_memory
         WHERE (type, label) IN (${placeholders})
         ORDER BY COALESCE(raw_mass, strength) DESC, last_reinforced DESC`,
      )
      .all(...params) as StoredPrefRow[];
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
        existing.evidence_mass =
          readStoredEvidenceMass(
            existing.evidence_count,
            existing.evidence_mass,
          ) *
            existingDecay +
          decayMultiplier;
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
        const created: MutablePrefRow = {
          id: restoredId,
          type: delta.type,
          label: delta.label,
          polarity: delta.polarity,
          strength,
          raw_mass: rawMass,
          evidence_count: 1,
          evidence_mass: decayMultiplier,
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

  writePreferenceRows(db, prefById.values());
  return { changedFeatureKeys: [...changedFeatureKeys], restoredDeltasByEvent };
}

const AUTO_HIDE_MIN_NEGATIVE_EVIDENCE = 2.5;
export const AUTO_HIDE_STRONG_DISLIKES = 'auto_hide_strong_dislikes';

// Gate new model hides only. Explicit filters, score adjustments and recovery
// of existing hides still follow their usual rules.
export function autoHideStrongDislikesEnabled(db: Database.Database): boolean {
  return (
    db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .pluck()
      .get(AUTO_HIDE_STRONG_DISLIKES) !== 'false'
  );
}

function emptyPreferenceState(): PreferenceState {
  return {
    adjustment: 0,
    shouldAutoHide: false,
    totalNegativeEvidence: 0,
    matchedFeatures: [],
  };
}

function preferenceAdjustment(signal: number): number {
  return Math.max(-25, Math.min(25, Math.round(signal * 8)));
}

// A single endorsement can match the next story's author, category and
// several overlapping phrases. Keep the first three net points, then let
// stronger matches approach six without tying every well-supported story.
// Direct actions, negative feedback and the auto-hide decision stay separate.
function preferenceRankAdjustment(signal: number): number {
  const points = preferenceAdjustment(signal);
  const excess = points - 3;
  if (excess <= 0) return points;
  return 3 + Math.round((1000 * (3 * excess)) / (3 + excess)) / 1000;
}

type OnPreferenceMatch = (
  item: ResolvedNetPreference,
  weightedImpact: number,
) => void;

function computePreferenceStateFromFeatures(
  features: Feature[],
  resolvedByKey: ReadonlyMap<string, ResolvedNetPreference>,
  onMatch?: OnPreferenceMatch,
): PreferenceState {
  if (!features.length || !resolvedByKey.size) {
    return emptyPreferenceState();
  }

  let signal = 0;
  let autoHideSignal = 0;
  let totalNegativeEvidence = 0;
  const negativeMatchesByKey = new Map<string, MatchedAutoHideFeature>();
  for (const feature of features) {
    if (!feature.weight) continue;
    const key = `${feature.type}|${feature.label}`;
    const item = resolvedByKey.get(key);
    if (!item) continue;
    const weightedImpact = feature.weight * item.signedStrength;
    signal += weightedImpact;
    onMatch?.(item, weightedImpact);
    // Rank with every match. A negative feature needs its own support to
    // hide a story, while even a weak positive can keep it visible.
    if (item.signedStrength < 0) {
      const effectiveNegativeEvidence = Math.max(
        0,
        item.negativeDecayedEvidence - item.positiveDecayedEvidence,
      );
      totalNegativeEvidence = Math.max(
        totalNegativeEvidence,
        effectiveNegativeEvidence,
      );
      if (effectiveNegativeEvidence >= AUTO_HIDE_MIN_NEGATIVE_EVIDENCE) {
        autoHideSignal += weightedImpact;
      }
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
    } else {
      autoHideSignal += weightedImpact;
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

  return {
    adjustment: preferenceRankAdjustment(signal),
    shouldAutoHide: preferenceAdjustment(autoHideSignal) <= -18,
    totalNegativeEvidence,
    matchedFeatures,
  };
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
    return emptyPreferenceState();
  }

  const now = options.now ?? Date.now();
  const features = extractFeatures(
    options.ignoreBodyContent ? { ...ctx, summary: '', content: '' } : ctx,
  );
  if (!features.length) {
    return emptyPreferenceState();
  }

  const placeholders = features.map(() => '(?, ?)').join(', ');
  const params = features.flatMap((feature) => [feature.type, feature.label]);
  const rows = db
    .prepare(
      `
    SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced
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
         AND before_state IS NOT after_state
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

  if (prefState.shouldAutoHide && autoHideStrongDislikesEnabled(db)) {
    // Guard model writes here so explicit feed rules keep their own semantics.
    const updated = db
      .prepare(
        `UPDATE articles
         SET hidden = 1, hidden_at = COALESCE(hidden_at, ?),
             state_version = state_version + 1, updated_at = ?
         WHERE id = ? AND hidden = 0
           AND (snoozed_until IS NULL OR snoozed_until <= ?)`,
      )
      .run(now, now, articleId, now);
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
           ) NOT IN ('preference_model', 'filter_rule')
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

  return scoreArticleBatches(uniqueIds, db, now, {
    autoHide:
      options.skipHeuristicUpdate || options.unreadOnlyAutoHide !== false
        ? 'unread'
        : 'all',
    skipHeuristicUpdate: options.skipHeuristicUpdate,
    ignoreBodyContentIds: options.ignoreBodyContentIds,
  });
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

  // Freeze eligibility and body availability before any auto-hides. Keep
  // only IDs and crawl flags for the full feed, loading bodies and their
  // matching preference features one batch at a time.
  const candidates = db
    .prepare(
      `
        SELECT a.id,
               CASE
                 WHEN COALESCE(a.read, 0) = 0
                  AND COALESCE(a.saved, 0) = 0
                  AND ${sqlArticleCrawlUnsettled('a', 'f')}
                 THEN 1 ELSE 0
               END AS crawl_unsettled
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.feed_id IN (SELECT value FROM json_each(?))
          AND f.enabled = 1
          AND a.cleared_at IS NULL
          AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1)
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
      `,
    )
    .all(JSON.stringify(uniqueFeedIds)) as Array<{
    id: string;
    crawl_unsettled: number;
  }>;
  const unsettled = new Set<string>();
  const ids = candidates.map((row) => {
    if (row.crawl_unsettled) unsettled.add(row.id);
    return row.id;
  });
  const hiddenIds = scoreArticleBatches(ids, db, now, {
    autoHide: 'unread',
    ignoreBodyContentIds: unsettled,
  });
  return { reconciledCount: candidates.length, hiddenIds };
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
                AND COALESCE(json_extract(${safeMeta}, '$.reason'), '') NOT IN ('preference_model', 'filter_rule')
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

export const AUTO_HIDE_RECONCILE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function reconcileAutoHiddenArticlesWithDetails(options?: {
  featureKeys?: Iterable<string>;
  excludeArticleIds?: Iterable<string>;
  allowUnhide?: boolean;
  skipHeuristicUpdate?: boolean;
  skipScoreUpdate?: boolean;
  skipUnhiddenScoreUpdate?: boolean;
  feedIds?: string[];
  maxAgeMs?: number | null;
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
    a.id, a.story_key,
    COALESCE(a.read, 0) AS read,
    COALESCE(a.saved, 0) AS saved,
    0 AS hidden,
    a.snoozed_until,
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
        AND a.id IN (
          SELECT article_id FROM user_interactions INDEXED BY idx_interactions_preference_hide
          WHERE ${ACTIVE_PREFERENCE_HIDE}
        )
  `;

  const now = options?.now ?? Date.now();
  const maxAgeMs =
    options?.maxAgeMs === undefined
      ? AUTO_HIDE_RECONCILE_MAX_AGE_MS
      : options.maxAgeMs;
  const recencyCutoff =
    typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs > 0
      ? now - maxAgeMs
      : null;
  const recencyClause = recencyCutoff !== null ? 'AND a.fetched_at >= ?' : '';
  const recencyParams = recencyCutoff !== null ? [recencyCutoff] : [];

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
              ${recencyClause}
              ${autoHideExistsClause}
          `,
          )
          .all(JSON.stringify(scopedFeedIds), ...recencyParams)
      : db
          .prepare(
            `
            SELECT ${candidateColumns}
            FROM articles a
            LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
            WHERE a.hidden = 1
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              ${recencyClause}
              ${autoHideExistsClause}
          `,
          )
          .all(...recencyParams)
  ) as Array<BatchScoringRow & { snoozed_until: number | null }>;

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
      extractFeatures(row, filterFeatures).some((feature) =>
        filterFeatures.has(`${feature.type}|${feature.label}`),
      ),
    );
    if (!activeCandidates.length) {
      return { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };
    }
  }

  const allowUnhide = options?.allowUnhide !== false;
  const skipScoreUpdate = Boolean(
    options?.skipScoreUpdate || options?.skipHeuristicUpdate,
  );
  const skipUnhiddenScoreUpdate = Boolean(
    skipScoreUpdate || options?.skipUnhiddenScoreUpdate,
  );
  const activeIds = activeCandidates.map((row) => row.id);
  const prefStates = computePreferenceStatesBatch(activeCandidates, db, now);
  const interests = skipScoreUpdate ? null : buildReadingInterests(db, now);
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
    const shouldStayModelHidden =
      prefStates.get(id)?.shouldAutoHide &&
      !isArticleSnoozed(row.snoozed_until, now);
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
            interests,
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
          interests,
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
         ) NOT IN ('preference_model', 'filter_rule')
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
    maxAgeMs?: number | null;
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
      maxAgeMs: options.maxAgeMs,
      now: options.now,
      db,
      skipScoreUpdate: options.skipScoreUpdate,
      skipHeuristicUpdate: options.skipHeuristicUpdate,
    }).unhiddenArticleIds.length;
  return db.inTransaction ? run() : db.transaction(run).immediate();
}

export type ArticleHideReason =
  | 'preference_model'
  | 'filter_rule'
  | 'manual_hide'
  | 'rejected'
  | 'hide_on_open'
  | 'cleared';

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
  if (latestRow.reason === 'filter_rule') {
    return 'filter_rule';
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
    } else if (latestRow.reason === 'filter_rule') {
      result.set(id, 'filter_rule');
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

export function calculateHeuristicScoresForArticles(
  articleIds: string[],
  options: {
    interactionsCleared?: boolean;
    readingInterests?: ReadingInterests | null;
    now?: number;
    db?: Database.Database;
  } = {},
): Map<string, number> {
  const scores = new Map<string, number>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return scores;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const interests = options.interactionsCleared
    ? null
    : options.readingInterests === undefined
      ? buildReadingInterests(db, now)
      : options.readingInterests;
  const prefRows = db
    .prepare(
      `SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced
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
    if (resolvedByKey.size > 0 || interests) {
      const rows = db
        .prepare(
          `SELECT a.id, a.story_key, a.read, a.saved, a.thumbs_up, a.thumbs_down,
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
          story_key: string;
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
        scores.set(
          row.id,
          heuristicScore(
            row,
            explicitHides.has(row.id),
            preferenceState.adjustment +
              readingInterestAdjustment(row, interests),
          ),
        );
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
        scores.set(row.id, heuristicScore(row, explicitHides.has(row.id), 0));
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
  const now = options.now ?? Date.now();
  const [row] = loadBatchScoringRows([articleId], db);
  if (!row) return 50;
  const ignored = options.ignoreBodyContent ? new Set([articleId]) : undefined;
  const prefs = computePreferenceStatesBatch([row], db, now, ignored).get(
    articleId,
  );
  return heuristicScore(
    row,
    hasExplicitHide(articleId, db, { excludeTrainingReset: true }),
    (prefs?.adjustment ?? 0) +
      readingInterestAdjustment(
        row,
        buildReadingInterests(db, now),
        options.ignoreBodyContent,
      ),
  );
}

function heuristicScore(
  row: Pick<BatchScoringRow, 'read' | 'saved' | 'thumbs_up' | 'thumbs_down'>,
  explicitlyHidden: boolean,
  adjustment: number,
): number {
  return Math.max(
    0,
    Math.min(
      100,
      50 +
        (row.read ? 2 : 0) +
        (row.saved ? 10 : 0) +
        (row.thumbs_up ? 25 : 0) -
        (row.thumbs_down ? 20 : 0) -
        (explicitlyHidden ? 10 : 0) +
        adjustment,
    ),
  );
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
  story_key: string;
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
};

function computePreferenceStatesBatch(
  contexts: ArticleContext[],
  db: Database.Database,
  now: number,
  ignoreBodyContentIds?: ReadonlySet<string>,
  onMatch?: OnPreferenceMatch,
  snapshot?: ReadonlyMap<string, ResolvedNetPreference>,
): Map<string, PreferenceState> {
  const preferenceStates = new Map<string, PreferenceState>();
  if (!contexts.length || snapshot?.size === 0) return preferenceStates;

  const featuresByArticle = new Map<string, Feature[]>();
  const uniqueFeaturePairs = new Map<string, [string, string]>();
  for (const ctx of contexts) {
    const features = extractFeatures(
      ignoreBodyContentIds?.has(ctx.id)
        ? { ...ctx, summary: '', content: '' }
        : ctx,
    );
    if (snapshot) {
      preferenceStates.set(
        ctx.id,
        computePreferenceStateFromFeatures(features, snapshot, onMatch),
      );
      continue;
    }
    featuresByArticle.set(ctx.id, features);
    for (const feature of features) {
      uniqueFeaturePairs.set(`${feature.type}|${feature.label}`, [
        feature.type,
        feature.label,
      ]);
    }
  }

  if (snapshot) return preferenceStates;
  const allPrefRows: PreferenceMemoryInputRow[] = [];
  const pairs = [...uniqueFeaturePairs.values()];
  for (let offset = 0; offset < pairs.length; offset += 350) {
    const chunk = pairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const prefRows = db
      .prepare(
        `
        SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced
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
      computePreferenceStateFromFeatures(features, resolvedByKey, onMatch),
    );
  }

  return preferenceStates;
}

function computeBatchArticleScore(
  row: BatchScoringRow,
  preferenceState: PreferenceState | undefined,
  isExplicitlyHidden: boolean,
  interests: ReadingInterests | null,
  ignoreSummary = false,
  interestMatches?: Map<string, number>,
): { heuristicScore: number; combinedScore: number | null } {
  const localScore = heuristicScore(
    row,
    isExplicitlyHidden,
    (preferenceState?.adjustment ?? 0) +
      readingInterestAdjustment(row, interests, ignoreSummary, interestMatches),
  );
  const aiComposite =
    Number(row.ai_relevance_score || 0) * 0.7 +
    Number(row.quality_score || 0) * 0.2 +
    Number(row.novelty_score || 0) * 0.1;
  const combinedScore = calculateCombinedScore({
    heuristic: localScore,
    aiComposite,
    jevScore:
      row.jev_score == null || !Number.isFinite(Number(row.jev_score))
        ? null
        : Number(row.jev_score),
    hasAiAnalysis: row.has_ai_analysis === 1,
  });
  return { heuristicScore: localScore, combinedScore };
}

/** Explain one article on demand using the same evidence, blend and exclusions
 * as local scoring. Never record an open, refresh a score or contact a provider. */
export function getArticleRankingReasons(
  articleId: string,
  db: Database.Database = getDb(),
  now = Date.now(),
): ArticleRankingReasons | null {
  const [row] = loadBatchScoringRows([articleId], db);
  if (!row) return null;
  const info = db
    .prepare(
      `
    SELECT a.published_at,
           (EXISTS (SELECT 1 FROM ranking_refresh_queue q WHERE q.article_id = a.id)
            OR EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.type = 'jev_process' AND j.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(j.payload) = 1
                         THEN json_extract(j.payload, '$.articleId') END = +a.id
            )) AS refresh_pending,
           CASE WHEN a.read = 0 AND a.saved = 0 AND ${sqlArticleCrawlUnsettled('a', 'f')}
                THEN 1 ELSE 0 END AS unsettled
      FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?
  `,
    )
    .get(articleId) as
    | {
        published_at: number | null;
        unsettled: number;
        refresh_pending: number;
      }
    | undefined;
  if (!info) return null;

  const matches: { item: ResolvedNetPreference; impact: number }[] = [];
  const prefs = computePreferenceStatesBatch(
    [row],
    db,
    now,
    info.unsettled ? new Set([articleId]) : undefined,
    (item, impact) => {
      if (item.id && impact) matches.push({ item, impact });
    },
  ).get(articleId);
  const hidden = hasExplicitHide(articleId, db, { excludeTrainingReset: true });
  const terms = new Map<string, number>();
  const { heuristicScore, combinedScore } = computeBatchArticleScore(
    row,
    prefs,
    hidden,
    buildReadingInterests(db, now),
    Boolean(info.unsettled),
    terms,
  );

  const feedback: ArticleRankingReasons['feedback'] = [];
  if (row.thumbs_up) feedback.push('liked');
  if (row.saved) feedback.push('saved');
  if (row.thumbs_down) feedback.push('disliked');
  if (row.read) feedback.push('read');
  if (hidden) feedback.push('hidden');

  return {
    freshness: publicationFreshness(info.published_at, now),
    feedback,
    preferences: matches
      .sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact))
      .slice(0, 3)
      .map(({ item }) => ({
        id: item.id,
        label: formatPreferenceLabel(item.label, item.type).slice(0, 100),
        type: formatPreferenceType(item.type, item.polarity),
        polarity: item.polarity,
      })),
    recentTerms: [
      ...new Set(
        [...terms]
          .sort((a, b) => b[1] - a[1])
          .map(([term]) => formatPreferenceLabel(term)),
      ),
    ].slice(0, 3),
    hasArticleAnalysis: row.has_ai_analysis === 1,
    hasProviderScore: row.jev_score != null && Number.isFinite(row.jev_score),
    pending:
      Boolean(info.refresh_pending) ||
      computeEffectiveArticleScore(heuristicScore, combinedScore) !==
        row.effective_score,
  };
}

function writeArticleScores(
  rows: LoadedScoringRow[],
  db: Database.Database,
  now: number,
  preferenceStates: ReadonlyMap<string, PreferenceState>,
  interests: ReadingInterests | null,
  ignoreBodyContentIds?: ReadonlySet<string>,
  skipUnchanged = false,
): void {
  const explicitlyHidden = getExplicitlyHiddenArticleIds(
    rows.map((row) => row.id),
    db,
    { excludeTrainingReset: true },
  );
  // The load query already captured the score before this batch's writes.
  const beforeScores = new Map(
    rows.map((row) => [row.id, Number(row.effective_score)]),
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
      interests,
      ignoreBodyContentIds?.has(row.id),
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
       WHERE articles.id = scores.id
         ${skipUnchanged ? 'AND (articles.heuristic_score IS NOT scores.heuristic_score OR articles.combined_score IS NOT scores.combined_score)' : ''}`,
    ).run(...params);
  }
  recordScoreChangesFromBeforeMap(db, beforeScores, { now, afterScores });
}

type AutoHideCandidate = Pick<BatchScoringRow, 'id' | 'read'> &
  Pick<PreferenceState, 'matchedFeatures'>;

function selectAutoHides(
  rows: BatchScoringRow[],
  preferenceStates: Map<string, PreferenceState>,
  unreadOnly = true,
): AutoHideCandidate[] {
  const candidates: AutoHideCandidate[] = [];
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
    if (prefState?.shouldAutoHide) {
      candidates.push({
        id: row.id,
        read: row.read,
        matchedFeatures: prefState.matchedFeatures,
      });
    }
  }

  return candidates;
}

function applyAutoHides(
  candidates: AutoHideCandidate[],
  db: Database.Database,
  now: number,
): Set<string> {
  const hiddenIds = new Set<string>();
  if (!candidates.length || !autoHideStrongDislikesEnabled(db))
    return hiddenIds;
  const autoHideCandidates = candidates.map((row) => row.id);
  const byId = new Map(candidates.map((row) => [row.id, row]));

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
           AND undone_at IS NULL
           AND before_state IS NOT after_state`,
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
           AND (snoozed_until IS NULL OR snoozed_until <= ?)
         RETURNING id`,
      )
      .all(now, now, ...chunk, now) as Array<{ id: string }>;
    for (const row of updatedRows) {
      newlyHiddenIds.push(row.id);
      hiddenIds.add(row.id);
    }
  }

  const newlyHiddenUnreadIds = newlyHiddenIds.filter(
    (id) => byId.get(id)?.read === 0,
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
         ) NOT IN ('preference_model', 'filter_rule')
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
      serializeAutoHideMetadata(byId.get(articleId)?.matchedFeatures),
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

type LoadedScoringRow = BatchScoringRow & { effective_score: number };

function loadBatchScoringRows(
  uniqueIds: string[],
  db: Database.Database,
  includeContent = true,
): LoadedScoringRow[] {
  const rows: LoadedScoringRow[] = [];
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const chunkRows = db
      .prepare(
        `
        SELECT a.id, a.story_key, a.read, a.saved,
               COALESCE(NULLIF(a.combined_score, 0), a.heuristic_score, 0) AS effective_score,
               COALESCE(a.hidden, 0) AS hidden,
               COALESCE(a.rejected, 0) AS rejected, a.thumbs_up,
               COALESCE(a.boosted, 0) AS boosted, a.thumbs_down,
               a.cleared_at,
               a.jev_score, a.title, a.summary, ${includeContent ? 'substr(a.content, 1, 8000)' : "''"} AS content,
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
      .all(...chunk) as LoadedScoringRow[];
    rows.push(...chunkRows);
  }
  return rows;
}

// Across several batches, resolve a small profile once. Otherwise only look
// up the features in the current batch. Both index probes have bounded work.
// Only content types and negative filters can depend on the body.
function scoringPreferences(db: Database.Database, now: number, count: number) {
  if (count === 1) return { needsBody: true };
  const cap = count > SQLITE_IN_CHUNK_SIZE ? 1024 : 0;
  const row = db
    .prepare(
      `
    SELECT EXISTS(SELECT 1 FROM user_preference_memory LIMIT 1 OFFSET ?) AS overflow,
           EXISTS(SELECT 1 FROM user_preference_memory WHERE type IN ('content_type', 'negative_filter')) AS needsBody
  `,
    )
    .get(cap) as { overflow: number; needsBody: number };
  const needsBody = Boolean(row.needsBody);
  if (row.overflow) return { needsBody };
  const entries = new Map<string, ResolvedNetPreference>();
  if (cap) {
    const rows = db
      .prepare(
        `
      SELECT id, type, label, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced
      FROM user_preference_memory
    `,
      )
      .iterate() as Iterable<PreferenceMemoryInputRow>;
    for (const item of resolveNetPreferences(rows, { now }))
      entries.set(`${item.type}|${item.label}`, item);
  }
  return { needsBody, entries };
}

/**
 * Score a single logical change in bounded groups. Keep the reading profile,
 * clock and history watermark fixed even if earlier batches hide articles.
 */
function scoreArticleBatches(
  uniqueIds: string[],
  db: Database.Database,
  now: number,
  options: {
    autoHide?: 'unread' | 'all';
    skipHeuristicUpdate?: boolean;
    skipUnchanged?: boolean;
    ignoreBodyContentIds?: ReadonlySet<string>;
  },
): Set<string> {
  const hiddenIds = new Set<string>();
  if (!uniqueIds.length) return hiddenIds;
  const run = () => {
    const { needsBody, entries } = scoringPreferences(
      db,
      now,
      uniqueIds.length,
    );
    if (entries?.size === 0 && options.skipHeuristicUpdate) return;
    const interests = options.skipHeuristicUpdate
      ? null
      : buildReadingInterests(db, now);

    // Accumulate sparse matches across batches without keeping their bodies.
    const pending: AutoHideCandidate[] = [];
    const flush = () => {
      for (const id of applyAutoHides(
        pending.splice(0, SQLITE_IN_CHUNK_SIZE),
        db,
        now,
      ))
        hiddenIds.add(id);
    };
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += SQLITE_IN_CHUNK_SIZE
    ) {
      const ids = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const rows = loadBatchScoringRows(ids, db, needsBody);
      if (!rows.length) continue;
      const states = computePreferenceStatesBatch(
        rows,
        db,
        now,
        options.ignoreBodyContentIds,
        undefined,
        entries,
      );
      if (!options.skipHeuristicUpdate) {
        writeArticleScores(
          rows,
          db,
          now,
          states,
          interests,
          options.ignoreBodyContentIds,
          options.skipUnchanged,
        );
      }
      if (options.autoHide) {
        pending.push(
          ...selectAutoHides(rows, states, options.autoHide === 'unread'),
        );
        if (pending.length >= SQLITE_IN_CHUNK_SIZE) flush();
      }
    }
    if (pending.length) flush();
  };

  if (uniqueIds.length > SQLITE_IN_CHUNK_SIZE) {
    const write = () => withScoreMutationContext({ db, reason: '' }, run);
    if (db.inTransaction) write();
    else db.transaction(write).immediate();
  } else {
    run();
  }
  return hiddenIds;
}

/** Batch-recompute heuristic_score and combined_score for a set of articles. */
export function updateHeuristicScores(
  articleIds: string[],
  dbOrOptions?:
    | Database.Database
    | { now?: number; db?: Database.Database; skipUnchanged?: boolean },
): void {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return;
  const options =
    dbOrOptions && 'prepare' in dbOrOptions
      ? { db: dbOrOptions }
      : (dbOrOptions ?? {});
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  if (uniqueIds.length === 1 && !options.skipUnchanged) {
    updateHeuristicScore(uniqueIds[0], { now, db });
    return;
  }
  scoreArticleBatches(uniqueIds, db, now, {
    skipUnchanged: options.skipUnchanged,
  });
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

/**
 * Resolve triggering negative preference attribution for preference_model
 * auto-hidden articles live from currently active negative preferences.
 */
export function resolveAutoHideAttributionForArticles(
  db: Database.Database,
  articleIds: readonly string[],
  options: { now?: number } = {},
): Map<string, AutoHideAttributionFeature[]> {
  const result = new Map<string, AutoHideAttributionFeature[]>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;

  const featuresById = new Map(
    loadBatchScoringRows(uniqueIds, db).map((row) => [
      row.id,
      extractFeatures({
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
      }),
    ]),
  );
  const wanted = new Map(
    [...featuresById.values()]
      .flat()
      .map((feature) => [
        `${feature.type}|${feature.label}`,
        [feature.type, feature.label],
      ]),
  );

  // Net preferences are resolved per (type, label), so only the keys these
  // articles carry are needed. Loading the whole table dominates this call.
  const prefRows = db
    .prepare(
      `SELECT p.id, p.type, p.label, p.polarity, p.strength, p.raw_mass,
              p.evidence_count, p.evidence_mass, p.last_reinforced
       FROM json_each(?) AS k
       CROSS JOIN user_preference_memory AS p
         ON p.type = k.value ->> 0 AND p.label = k.value ->> 1`,
    )
    .all(JSON.stringify([...wanted.values()])) as PreferenceMemoryInputRow[];
  const now = options.now ?? Date.now();
  const resolvedByKey = new Map<string, ResolvedNetPreference>(
    resolveNetPreferences(prefRows, { now }).map((item) => [
      `${item.type}|${item.label}`,
      item,
    ]),
  );

  if (resolvedByKey.size === 0) return result;

  for (const [id, features] of featuresById) {
    const prefState = computePreferenceStateFromFeatures(
      features,
      resolvedByKey,
    );
    if (prefState.matchedFeatures.length > 0) {
      result.set(
        id,
        prefState.matchedFeatures.map((feature) => ({
          ...feature,
          active: true,
        })),
      );
    }
  }

  return result;
}
