import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import {
  buildActiveModelAutoHidePredicateSql,
  buildArticleHideReasonSql,
  buildLatestHideInteractionSubquery,
  forEachChunk,
  HIDE_DECISION_ACTIONS,
  insertInteractionsBatch,
  interactionActiveSql,
  interactionMetadataFieldSql,
  interactionSetMetadataSql,
  markInteractionsUndone,
  parseInteractionMetadata,
  selectByIdsInChunks,
  type ArticleHideReason,
} from '#lib/server/interaction-helpers.ts';
import crypto from 'node:crypto';
import { parseJsonTextArray } from '#lib/server/normalization.ts';
import {
  clamp,
  computeCombinedScoreFromRow,
  DEFAULT_HEURISTIC_SCORE,
  refreshCombinedScore,
} from '#lib/server/scoring.ts';

export type { ArticleHideReason };

export const HEURISTIC_BASE_SCORE = DEFAULT_HEURISTIC_SCORE;
export const HEURISTIC_READ_BONUS = 2;
export const HEURISTIC_SAVED_BONUS = 10;
export const HEURISTIC_THUMBS_UP_BONUS = 25;
export const HEURISTIC_THUMBS_DOWN_PENALTY = 20;
export const HEURISTIC_EXPLICIT_HIDE_PENALTY = 10;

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

export type PreferenceState = {
  adjustment: number;
  totalNegativeEvidence: number;
};

export type PreferenceMemoryDelta = {
  preferenceId: string;
  type: string;
  label: string;
  polarity: 'positive' | 'negative';
  delta: number;
};

type PreferenceUpsertResult = {
  preferenceId: string;
  delta: number;
};

export type PreferenceMemoryInputRow = {
  id?: string;
  type: string;
  label: string;
  polarity: string;
  strength: number | null;
  raw_mass?: number | null;
  evidence_count: number | null;
  last_reinforced: number | null;
  explanation?: string | null;
  created_at?: number | null;
};

export type ResolvedNetPreference = {
  id: string;
  type: string;
  label: string;
  polarity: 'positive' | 'negative';
  strength: number;
  raw_mass: number;
  net_mass: number;
  evidence_count: number;
  opposing_evidence_count: number;
  effective_evidence: number;
  last_reinforced: number;
  explanation: string;
  created_at: number;
};

type StoredPreferenceRow = {
  type: string;
  label: string;
  polarity: string;
  strength: number;
  raw_mass: number | null;
  evidence_count: number;
  last_reinforced: number;
};

type PersistedPreferenceRow = StoredPreferenceRow & {
  id: string;
  polarity: 'positive' | 'negative';
  created_at: number;
};

const TITLE_PHRASE_LIMIT = 8;
const MAX_AUTHOR_LENGTH = 512;
const DECAY_HALF_LIFE_DAYS = 45;
const NET_MASS_EPSILON = 1e-9;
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

const SQLITE_IN_CHUNK_SIZE = 400;

function getArticleContexts(
  articleIds: string[],
  db: Database.Database = getDb(),
): Map<string, ArticleContext> {
  const rows = selectByIdsInChunks<ArticleContext>(
    articleIds,
    (placeholders) => `
      SELECT a.id, a.title, a.summary, substr(a.content, 1, 8000) AS content,
             substr(a.author, 1, 512) AS author, a.categories,
             COALESCE(am.topics, '[]') AS ai_topics,
             COALESCE(am.entities, '[]') AS ai_entities,
             COALESCE(am.content_type, '') AS ai_content_type,
             COALESCE(am.signals, '[]') AS ai_signals
      FROM articles a
      LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
      WHERE a.id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/** Return normalized preference feature keys for a bounded set of articles. */
export function getPreferenceFeatureKeysForArticles(
  articleIds: string[],
  db: Database.Database = getDb(),
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const [id, row] of getArticleContexts(articleIds, db)) {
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

export function getUnclampedDecayedStrength(
  strength: number,
  lastReinforced: number,
  now = Date.now(),
): number {
  const numeric = Number.isFinite(strength) ? strength : 0;
  if (!lastReinforced || !Number.isFinite(lastReinforced)) {
    return Math.max(0, numeric);
  }
  return Math.max(0, numeric * getDecayMultiplier(lastReinforced, now));
}

export function getDecayedStrength(
  strength: number,
  lastReinforced: number,
  nowOrOptions?: number | { now?: number; decayMissingFromEpoch?: boolean },
): number {
  const options =
    typeof nowOrOptions === 'number'
      ? { now: nowOrOptions, decayMissingFromEpoch: false }
      : {
          now: nowOrOptions?.now ?? Date.now(),
          decayMissingFromEpoch: Boolean(nowOrOptions?.decayMissingFromEpoch),
        };
  const normalizedStrength = Number.isFinite(strength) ? strength : 0;
  if (
    !options.decayMissingFromEpoch &&
    (!lastReinforced || !Number.isFinite(lastReinforced))
  ) {
    return clamp(normalizedStrength, 0, 1);
  }
  return clamp(
    normalizedStrength *
      getDecayMultiplier(
        lastReinforced,
        options.now,
        options.decayMissingFromEpoch,
      ),
    0,
    1,
  );
}

export function readStoredStrengthAndMass(row: {
  strength: number | null | undefined;
  raw_mass?: number | null | undefined;
}): { strength: number; rawMass: number } {
  const numericStrength = Number(row.strength ?? 0);
  const rawStrength = Number.isFinite(numericStrength) ? numericStrength : 0;
  const boundedStrength = clamp(rawStrength, 0, 1);
  const numericMass = row.raw_mass == null ? NaN : Number(row.raw_mass);
  const rawMass = Number.isFinite(numericMass)
    ? Math.max(0, numericMass)
    : Math.max(0, rawStrength);
  return {
    strength: boundedStrength,
    rawMass: Math.max(boundedStrength, rawMass),
  };
}

export function resolveNetPreferences(
  rows: PreferenceMemoryInputRow[],
  options: { now?: number; decayMissingFromEpoch?: boolean } = {},
): ResolvedNetPreference[] {
  const now = options.now ?? Date.now();
  const decayMissingFromEpoch = Boolean(options.decayMissingFromEpoch);

  type PolarityBucket = {
    id: string;
    bestDecayedMass: number;
    decayedMass: number;
    decayedStrength: number;
    rawEvidence: number;
    decayedEvidence: number;
    lastReinforced: number;
    explanation: string;
    createdAt: number;
  };

  const emptyBucket = (): PolarityBucket => ({
    id: '',
    bestDecayedMass: -1,
    decayedMass: 0,
    decayedStrength: 0,
    rawEvidence: 0,
    decayedEvidence: 0,
    lastReinforced: 0,
    explanation: '',
    createdAt: 0,
  });

  const grouped = new Map<
    string,
    {
      type: string;
      label: string;
      positive: PolarityBucket;
      negative: PolarityBucket;
    }
  >();

  for (const row of rows) {
    if (row.polarity !== 'positive' && row.polarity !== 'negative') continue;
    const key = `${row.type}\0${row.label}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        type: row.type,
        label: row.label,
        positive: emptyBucket(),
        negative: emptyBucket(),
      };
      grouped.set(key, entry);
    }

    const stored = readStoredStrengthAndMass(row);
    const lastReinforced = Number(row.last_reinforced || 0);
    const decayMultiplier = getDecayMultiplier(
      lastReinforced,
      now,
      decayMissingFromEpoch,
    );
    const decayedMass = stored.rawMass * decayMultiplier;
    const decayedStrength = clamp(stored.strength * decayMultiplier, 0, 1);
    const rawEvidence = Math.max(
      0,
      Math.trunc(Number(row.evidence_count || 0)),
    );
    const decayedEvidence =
      Math.max(0, Number(row.evidence_count || 0)) * decayMultiplier;
    const createdAt = Number(row.created_at || 0);

    const bucket =
      row.polarity === 'positive' ? entry.positive : entry.negative;
    bucket.decayedMass += decayedMass;
    bucket.decayedStrength = clamp(
      bucket.decayedStrength + decayedStrength,
      0,
      1,
    );
    bucket.rawEvidence += rawEvidence;
    bucket.decayedEvidence += decayedEvidence;
    if (lastReinforced > bucket.lastReinforced) {
      bucket.lastReinforced = lastReinforced;
    }
    if (!bucket.createdAt || (createdAt > 0 && createdAt < bucket.createdAt)) {
      bucket.createdAt = createdAt;
    }
    if (decayedMass > bucket.bestDecayedMass) {
      bucket.bestDecayedMass = decayedMass;
      bucket.id = row.id || '';
      if (row.explanation) {
        bucket.explanation = row.explanation;
      }
    } else if (!bucket.explanation && row.explanation) {
      bucket.explanation = row.explanation;
    }
  }

  const resolved: ResolvedNetPreference[] = [];
  for (const entry of grouped.values()) {
    const netMass = entry.positive.decayedMass - entry.negative.decayedMass;
    if (Math.abs(netMass) <= NET_MASS_EPSILON) continue;

    const polarity: 'positive' | 'negative' =
      netMass > 0 ? 'positive' : 'negative';
    const dominant = polarity === 'positive' ? entry.positive : entry.negative;
    const opposing = polarity === 'positive' ? entry.negative : entry.positive;
    const absNetMass = Math.abs(netMass);
    const strength = clamp(
      Math.min(dominant.decayedStrength, absNetMass),
      0,
      1,
    );
    if (strength <= NET_MASS_EPSILON) continue;

    resolved.push({
      id: dominant.id || `${entry.type}:${entry.label}:${polarity}`,
      type: entry.type,
      label: entry.label,
      polarity,
      strength,
      raw_mass: absNetMass,
      net_mass: netMass,
      evidence_count: Math.max(1, dominant.rawEvidence),
      opposing_evidence_count: opposing.rawEvidence,
      effective_evidence: Math.max(
        0,
        dominant.decayedEvidence - opposing.decayedEvidence,
      ),
      last_reinforced: dominant.lastReinforced,
      explanation: dominant.explanation || opposing.explanation || '',
      created_at: dominant.createdAt || dominant.lastReinforced,
    });
  }

  resolved.sort(
    (a, b) =>
      b.strength - a.strength ||
      b.raw_mass - a.raw_mass ||
      b.last_reinforced - a.last_reinforced,
  );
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

type PreferenceCoreWriteFields = {
  id: string;
  evidence_count: number;
  last_reinforced: number;
};

type PreferenceUpdateWriteRow = PreferenceCoreWriteFields & {
  strength: number;
  raw_mass: number | null;
};

type PreferenceInsertWriteRow = PreferenceCoreWriteFields & {
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  raw_mass: number;
  explanation?: string;
  created_at: number;
};

function reinforceMutablePreferenceRow(
  existing: {
    strength: number;
    raw_mass: number;
    evidence_count: number;
    last_reinforced: number;
    isDirty: boolean;
  },
  addedDelta: number,
  now: number,
): number {
  const stored = readStoredStrengthAndMass(existing);
  const decayFactor = getDecayMultiplier(existing.last_reinforced, now);
  const decayedStrength = clamp(stored.strength * decayFactor, 0, 1);
  const decayedMass = Math.max(0, stored.rawMass * decayFactor);
  const nextMass = Math.max(0, decayedMass + addedDelta);
  const nextStrength = clamp(
    Math.max(decayedStrength + addedDelta, nextMass),
    0,
    1,
  );
  existing.strength = nextStrength;
  existing.raw_mass = Math.max(nextStrength, nextMass);
  existing.evidence_count = (existing.evidence_count || 0) + 1;
  existing.last_reinforced = now;
  existing.isDirty = true;
  return Math.max(0, existing.raw_mass - decayedMass);
}

function batchUpdatePreferenceRows(rows: PreferenceUpdateWriteRow[]): void {
  if (!rows.length) return;
  const db = getDb();
  forEachChunk(rows, 150, (chunk) => {
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      clamp(row.strength, 0, 1),
      Math.max(0, row.raw_mass ?? row.strength),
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
  });
}

function batchInsertPreferenceRows(rows: PreferenceInsertWriteRow[]): void {
  if (!rows.length) return;
  const db = getDb();
  forEachChunk(rows, 80, (chunk) => {
    const valuesSql = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.label,
      row.type,
      row.polarity,
      clamp(row.strength, 0, 1),
      Math.max(0, row.raw_mass),
      row.evidence_count,
      row.last_reinforced,
      row.explanation ?? '',
      row.created_at,
    ]);
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  });
}

function queryPreferenceRowsByFeaturePairs<Row extends StoredPreferenceRow>(
  columnsSql: string,
  pairs: Array<[string, string]>,
  orderBySql = '',
  db: Database.Database = getDb(),
): Row[] {
  if (!pairs.length) return [];
  const results: Row[] = [];
  forEachChunk(pairs, 350, (chunk) => {
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const rows = db
      .prepare(
        `SELECT ${columnsSql}
         FROM user_preference_memory
         WHERE (type, label) IN (${placeholders})
         ${orderBySql}`,
      )
      .all(...params) as Row[];
    results.push(...rows);
  });
  return results;
}

export function updatePreferenceMemoryFromInteraction(
  articleId: string,
  type: InteractionType,
  capturedDeltas?: PreferenceMemoryDelta[],
): string[] {
  const { changedFeatureKeys, deltasByItem } =
    updatePreferenceMemoryFromInteractions([{ articleId, type }]);
  if (capturedDeltas && deltasByItem[0]?.length) {
    capturedDeltas.push(...deltasByItem[0]);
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
  const featurePairMap = new Map<string, [string, string]>();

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
      featurePairMap.set(`${feature.type}\0${feature.label}`, [
        feature.type,
        feature.label,
      ]);
    }
  }

  if (!featurePairMap.size) return { changedFeatureKeys: [], deltasByItem };

  type MutablePrefRow = PersistedPreferenceRow & {
    raw_mass: number;
    isNew: boolean;
    isDirty: boolean;
  };

  const now = Date.now();
  const prefByTriple = new Map<string, MutablePrefRow>();
  const storedRows = queryPreferenceRowsByFeaturePairs<PersistedPreferenceRow>(
    'id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at',
    [...featurePairMap.values()],
    'ORDER BY COALESCE(raw_mass, strength) DESC, strength DESC',
  );
  for (const row of storedRows) {
    const tripleKey = `${row.type}\0${row.label}\0${row.polarity}`;
    if (!prefByTriple.has(tripleKey)) {
      const stored = readStoredStrengthAndMass(row);
      prefByTriple.set(tripleKey, {
        ...row,
        strength: stored.strength,
        raw_mass: stored.rawMass,
        isNew: false,
        isDirty: false,
      });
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
      const appliedDelta = reinforceMutablePreferenceRow(existing, delta, now);
      return {
        preferenceId: existing.id,
        delta: appliedDelta,
      };
    }

    const rawMass = Math.max(0.02, delta);
    const strength = clamp(rawMass, 0, 1);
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
      const polarities: Array<['negative' | 'positive', number]> = [
        ['negative', item.negativeDelta],
        ['positive', item.positiveDelta],
      ];
      for (const [polarity, polarityDelta] of polarities) {
        if (!polarityDelta) continue;
        const update = applyUpsert(
          feature.type,
          feature.label,
          polarity,
          polarityDelta * feature.weight,
        );
        itemDeltas.push({
          preferenceId: update.preferenceId,
          type: feature.type,
          label: feature.label,
          polarity,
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

  batchInsertPreferenceRows(toInsert);
  batchUpdatePreferenceRows(toUpdate);

  return { changedFeatureKeys: [...changedFeatureKeys], deltasByItem };
}

function parseValidPreferenceDeltas(value: unknown): PreferenceMemoryDelta[] {
  if (!Array.isArray(value)) return [];
  const valid: PreferenceMemoryDelta[] = [];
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
    valid.push({
      preferenceId: delta.preferenceId,
      type: delta.type,
      label: delta.label,
      polarity: delta.polarity,
      delta: delta.delta,
    });
  }
  return valid;
}

/** Remove the preference contribution captured on one operation's interaction. */
export function reversePreferenceMemoryDeltas(
  value: unknown,
  interactionTimestamp: number,
): string[] {
  return reversePreferenceMemoryDeltasBatch([
    { deltas: value, timestamp: interactionTimestamp },
  ]);
}

export type RetractInteractionsInput =
  | {
      articleId: string;
      operationId: string;
      undoOperationId: string;
      now: number;
    }
  | {
      articleId: string;
      interactionTypes: readonly string[];
      unscopedOnly?: boolean;
      excludeAuto?: boolean;
      undoOperationId?: string;
      now: number;
    };

/** Reverse preference deltas and mark a matched set of interaction rows undone. */
export function retractInteractionEvents(
  events: ReadonlyArray<{
    id: string;
    timestamp: number;
    metadata: string | null;
  }>,
  now: number,
  undoOperationId?: string,
): string[] {
  if (!events.length) return [];
  const reversedKeys = reversePreferenceMemoryDeltasBatch(
    events.map((event) => ({
      deltas: parseInteractionMetadata(event.metadata).preference_deltas,
      timestamp: Number(event.timestamp),
    })),
  );
  markInteractionsUndone(
    events.map((event) => event.id),
    now,
    undoOperationId,
  );
  return reversedKeys;
}

/** Retract matching active interaction rows and reverse captured preference deltas. */
export function retractActiveInteractions(
  input: RetractInteractionsInput,
): string[] {
  const whereParts = ['article_id = ?'];
  const params: string[] = [input.articleId];

  if ('operationId' in input) {
    if (!input.operationId) return [];
    whereParts.push(`${interactionMetadataFieldSql('operation_id')} = ?`);
    params.push(input.operationId);
  } else {
    const types = [...new Set(input.interactionTypes)];
    if (!types.length) return [];
    whereParts.push(`interaction_type IN (${types.map(() => '?').join(', ')})`);
    params.push(...types);
    if (input.unscopedOnly) {
      whereParts.push(
        `COALESCE(${interactionMetadataFieldSql('operation_id')}, '') = ''`,
      );
    }
    if (input.excludeAuto) {
      whereParts.push(
        `COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0`,
      );
    }
  }
  whereParts.push(interactionActiveSql('metadata', 'is_null'));

  const db = getDb();
  const events = db
    .prepare(
      `SELECT id, timestamp, metadata FROM user_interactions
       WHERE ${whereParts.join(' AND ')}
       ORDER BY rowid ASC`,
    )
    .all(...params) as Array<{
    id: string;
    timestamp: number;
    metadata: string | null;
  }>;
  return retractInteractionEvents(events, input.now, input.undoOperationId);
}

/** Batch-reverse preference contributions across multiple undone interactions. */
export function reversePreferenceMemoryDeltasBatch(
  events: Array<{ deltas: unknown; timestamp: number }>,
): string[] {
  const parsedEvents: Array<{
    deltas: PreferenceMemoryDelta[];
    timestamp: number;
  }> = [];
  const candidateIds = new Set<string>();

  for (const event of events) {
    const valid = parseValidPreferenceDeltas(event.deltas);
    if (valid.length > 0) {
      for (const delta of valid) {
        candidateIds.add(delta.preferenceId);
      }
      parsedEvents.push({ deltas: valid, timestamp: event.timestamp });
    }
  }

  if (!candidateIds.size) return [];

  const db = getDb();
  const now = Date.now();
  type StoredRowWithId = StoredPreferenceRow & { id: string };
  const existingById = new Map<string, StoredRowWithId>();
  const rows = selectByIdsInChunks<StoredRowWithId>(
    [...candidateIds],
    (placeholders) => `
      SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced
      FROM user_preference_memory
      WHERE id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
  );
  for (const row of rows) {
    const stored = readStoredStrengthAndMass(row);
    existingById.set(row.id, {
      ...row,
      strength: stored.strength,
      raw_mass: stored.rawMass,
    });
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
        continue;
      }

      reversedFeatureKeys.add(`${delta.type}|${delta.label}`);
      const remainingEvidence = Math.max(0, existing.evidence_count - 1);
      const stored = readStoredStrengthAndMass(existing);
      const rowDecay = getDecayMultiplier(existing.last_reinforced, now);
      const currentMass = Math.max(0, stored.rawMass * rowDecay);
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
        const nextStrength = clamp(nextMass, 0, 1);
        existing.strength = nextStrength;
        existing.raw_mass = Math.max(nextStrength, nextMass);
        existing.evidence_count = remainingEvidence;
        existing.last_reinforced = now;
        idsToUpdate.add(existing.id);
      }
    }
  }

  forEachChunk([...idsToDelete], SQLITE_IN_CHUNK_SIZE, (chunk) => {
    db.prepare(
      `DELETE FROM user_preference_memory WHERE id IN (${chunk.map(() => '?').join(', ')})`,
    ).run(...chunk);
  });

  const updateList = [...idsToUpdate]
    .map((id) => existingById.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  batchUpdatePreferenceRows(updateList);

  return [...reversedFeatureKeys];
}

/**
 * Restore preference memory deltas that were previously reversed when a later
 * superseding operation (e.g. unthumbs_up, unsave, unhide) is itself undone.
 */
export function restorePreferenceMemoryDeltasBatch(
  events: Array<{ deltas: unknown; timestamp: number }>,
): {
  changedFeatureKeys: string[];
  restoredDeltasByEvent: Array<PreferenceMemoryDelta[] | null>;
} {
  const restoredDeltasByEvent: Array<PreferenceMemoryDelta[] | null> =
    events.map(() => null);
  const parsedByIndex = new Map<number, PreferenceMemoryDelta[]>();
  const candidateIds = new Set<string>();
  const featurePairMap = new Map<string, [string, string]>();

  events.forEach((event, idx) => {
    const valid = parseValidPreferenceDeltas(event.deltas);
    if (valid.length > 0) {
      parsedByIndex.set(idx, valid);
      for (const delta of valid) {
        candidateIds.add(delta.preferenceId);
        featurePairMap.set(`${delta.type}\0${delta.label}`, [
          delta.type,
          delta.label,
        ]);
      }
    }
  });

  if (!parsedByIndex.size) {
    return { changedFeatureKeys: [], restoredDeltasByEvent };
  }

  const now = Date.now();
  type MutableRow = PersistedPreferenceRow & {
    raw_mass: number;
    isNew: boolean;
    isDirty: boolean;
  };
  const byId = new Map<string, MutableRow>();
  const byTriple = new Map<string, MutableRow>();

  const registerExisting = (row: PersistedPreferenceRow) => {
    if (byId.has(row.id)) return;
    const stored = readStoredStrengthAndMass(row);
    const mutable: MutableRow = {
      ...row,
      strength: stored.strength,
      raw_mass: stored.rawMass,
      isNew: false,
      isDirty: false,
    };
    byId.set(row.id, mutable);
    const tripleKey = `${row.type}\0${row.label}\0${row.polarity}`;
    if (!byTriple.has(tripleKey)) {
      byTriple.set(tripleKey, mutable);
    }
  };

  for (const row of selectByIdsInChunks<PersistedPreferenceRow>(
    [...candidateIds],
    (placeholders) => `
      SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
      FROM user_preference_memory
      WHERE id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
  )) {
    registerExisting(row);
  }

  for (const row of queryPreferenceRowsByFeaturePairs<PersistedPreferenceRow>(
    'id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at',
    [...featurePairMap.values()],
    'ORDER BY COALESCE(raw_mass, strength) DESC, strength DESC',
  )) {
    registerExisting(row);
  }

  const changedFeatureKeys = new Set<string>();

  for (const [eventIndex, deltas] of parsedByIndex) {
    const eventTimestamp = events[eventIndex].timestamp;
    const eventDecay = getDecayMultiplier(eventTimestamp, now);
    const restoredDeltas: PreferenceMemoryDelta[] = [];

    for (const delta of deltas) {
      changedFeatureKeys.add(`${delta.type}|${delta.label}`);
      const scaledDelta = Math.max(0, delta.delta * eventDecay);
      const tripleKey = `${delta.type}\0${delta.label}\0${delta.polarity}`;
      const idMatch = byId.get(delta.preferenceId);
      const existing =
        idMatch &&
        idMatch.type === delta.type &&
        idMatch.label === delta.label &&
        idMatch.polarity === delta.polarity
          ? idMatch
          : byTriple.get(tripleKey);

      if (existing) {
        const appliedAtNow = reinforceMutablePreferenceRow(
          existing,
          scaledDelta,
          now,
        );
        restoredDeltas.push({
          preferenceId: existing.id,
          type: delta.type,
          label: delta.label,
          polarity: delta.polarity,
          delta: eventDecay > 0 ? appliedAtNow / eventDecay : appliedAtNow,
        });
      } else {
        const idAvailable =
          delta.preferenceId && !byId.has(delta.preferenceId)
            ? delta.preferenceId
            : crypto.randomUUID();
        const createdAt =
          Number.isFinite(eventTimestamp) && eventTimestamp > 0
            ? eventTimestamp
            : now;
        const rawMass = Math.max(0.02, scaledDelta);
        const strength = clamp(rawMass, 0, 1);
        const created: MutableRow = {
          id: idAvailable,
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
        byId.set(idAvailable, created);
        byTriple.set(tripleKey, created);
        restoredDeltas.push({
          preferenceId: idAvailable,
          type: delta.type,
          label: delta.label,
          polarity: delta.polarity,
          delta: eventDecay > 0 ? rawMass / eventDecay : rawMass,
        });
      }
    }

    restoredDeltasByEvent[eventIndex] = restoredDeltas;
  }

  const toInsert: MutableRow[] = [];
  const toUpdate: MutableRow[] = [];
  for (const row of byId.values()) {
    if (!row.isDirty) continue;
    if (row.isNew) toInsert.push(row);
    else toUpdate.push(row);
  }

  batchInsertPreferenceRows(toInsert);
  batchUpdatePreferenceRows(toUpdate);

  return {
    changedFeatureKeys: [...changedFeatureKeys],
    restoredDeltasByEvent,
  };
}

function computePreferenceStateFromFeatures(
  features: Feature[],
  resolvedByKey: Map<string, ResolvedNetPreference>,
): PreferenceState {
  if (!features.length) return { adjustment: 0, totalNegativeEvidence: 0 };

  let signal = 0;
  let totalNegativeEvidence = 0;

  for (const feature of features) {
    if (!feature.weight) continue;
    const resolved = resolvedByKey.get(`${feature.type}|${feature.label}`);
    if (!resolved) continue;

    const contribution = feature.weight * resolved.strength;
    if (resolved.polarity === 'positive') {
      signal += contribution;
    } else if (resolved.polarity === 'negative') {
      signal -= contribution;
      totalNegativeEvidence = Math.max(
        totalNegativeEvidence,
        resolved.effective_evidence,
      );
    }
  }

  const adjustment = clamp(Math.round(signal * 8), -25, 25);
  return { adjustment, totalNegativeEvidence };
}

function loadResolvedPreferencesByFeaturePairs(
  pairs: Array<[string, string]>,
  now = Date.now(),
  db: Database.Database = getDb(),
): Map<string, ResolvedNetPreference> {
  const rows = queryPreferenceRowsByFeaturePairs<
    StoredPreferenceRow & {
      id: string;
      explanation: string | null;
      created_at: number;
    }
  >(
    'id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at',
    pairs,
    '',
    db,
  );
  const resolved = resolveNetPreferences(rows, { now });
  return new Map(resolved.map((item) => [`${item.type}|${item.label}`, item]));
}

function computePreferenceStatesFromContexts(
  contexts: readonly ArticleContext[],
  now: number,
  db: Database.Database,
): Map<string, PreferenceState> {
  const result = new Map<string, PreferenceState>();
  if (!contexts.length) return result;

  const featuresByArticle = new Map<string, Feature[]>();
  const pairMap = new Map<string, [string, string]>();

  for (const ctx of contexts) {
    const features = extractFeatures(ctx);
    featuresByArticle.set(ctx.id, features);
    for (const feature of features) {
      pairMap.set(`${feature.type}|${feature.label}`, [
        feature.type,
        feature.label,
      ]);
    }
  }

  const resolvedByKey = pairMap.size
    ? loadResolvedPreferencesByFeaturePairs([...pairMap.values()], now, db)
    : new Map<string, ResolvedNetPreference>();

  for (const ctx of contexts) {
    const features = featuresByArticle.get(ctx.id) || [];
    result.set(
      ctx.id,
      computePreferenceStateFromFeatures(features, resolvedByKey),
    );
  }
  return result;
}

export function getPreferenceStatesForArticles(
  articleIds: string[],
  now = Date.now(),
  db: Database.Database = getDb(),
): Map<string, PreferenceState> {
  const result = new Map<string, PreferenceState>();
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return result;

  const contexts = getArticleContexts(uniqueIds, db);
  const computed = computePreferenceStatesFromContexts(
    [...contexts.values()],
    now,
    db,
  );
  for (const id of uniqueIds) {
    result.set(
      id,
      computed.get(id) ?? { adjustment: 0, totalNegativeEvidence: 0 },
    );
  }
  return result;
}

export function getPreferenceStateForArticle(
  articleId: string,
  options: { now?: number; db?: Database.Database } = {},
): PreferenceState {
  return (
    getPreferenceStatesForArticles(
      [articleId],
      options.now ?? Date.now(),
      options.db ?? getDb(),
    ).get(articleId) ?? {
      adjustment: 0,
      totalNegativeEvidence: 0,
    }
  );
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

type AutoHideFlagColumns = {
  read: number;
  saved: number;
  hidden: number;
  rejected: number;
  thumbs_up: number;
  thumbs_down: number;
  cleared_at: number | null;
};

type AutoHideFlagsRow = AutoHideFlagColumns & {
  id: string;
};

function uniqueNonEmptyIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].filter(Boolean);
}

function isRowFlagExemptFromAutoHide(row: AutoHideFlagColumns): boolean {
  return Boolean(
    row.read ||
    row.saved ||
    row.hidden ||
    row.rejected ||
    row.thumbs_up ||
    row.thumbs_down ||
    row.cleared_at !== null,
  );
}

function collectRestoreProtectedArticleIds(
  articleIds: readonly string[],
  db: Database.Database = getDb(),
): Set<string> {
  const protectedIds = new Set<string>();
  const uniqueIds = uniqueNonEmptyIds(articleIds);
  if (!uniqueIds.length) return protectedIds;

  for (const row of selectByIdsInChunks<{ article_id: string }>(
    uniqueIds,
    (placeholders) => `
      SELECT DISTINCT article_id
      FROM user_interactions
      WHERE article_id IN (${placeholders})
        AND interaction_type IN ('restore', 'unhide', 'unreject', 'boost', 'thumbs_up')
        AND ${interactionActiveSql()}
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  )) {
    protectedIds.add(row.article_id);
  }

  const remaining = uniqueIds.filter((id) => !protectedIds.has(id));
  if (!remaining.length) return protectedIds;

  for (const row of selectByIdsInChunks<{ article_id: string }>(
    remaining,
    (placeholders) => `
      SELECT DISTINCT article_id
      FROM article_state_history
      WHERE article_id IN (${placeholders})
        AND action IN ('restore', 'unhide', 'unreject', 'boost', 'thumbs_up')
        AND undone_at IS NULL
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  )) {
    protectedIds.add(row.article_id);
  }

  return protectedIds;
}

function getAutoHideExemptArticleIds(
  articleIds: readonly string[],
  db: Database.Database = getDb(),
): Set<string> {
  const uniqueIds = uniqueNonEmptyIds(articleIds);
  const existingRows = selectByIdsInChunks<AutoHideFlagsRow>(
    uniqueIds,
    (placeholders) => `
      SELECT id, read, saved, hidden, rejected, thumbs_up, thumbs_down, cleared_at
      FROM articles
      WHERE id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );

  const existingIds = new Set(existingRows.map((row) => row.id));
  const exemptIds = new Set<string>();
  const remainingIds: string[] = [];

  for (const id of uniqueIds) {
    if (!existingIds.has(id)) exemptIds.add(id);
  }
  for (const row of existingRows) {
    if (isRowFlagExemptFromAutoHide(row)) {
      exemptIds.add(row.id);
    } else {
      remainingIds.push(row.id);
    }
  }

  if (!remainingIds.length) return exemptIds;
  for (const id of collectRestoreProtectedArticleIds(remainingIds, db)) {
    exemptIds.add(id);
  }
  return exemptIds;
}

export function isArticleExemptFromAutoHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  return getAutoHideExemptArticleIds([articleId], db).has(articleId);
}

export type ApplyPreferenceModelBatchOptions = {
  db?: Database.Database;
  now?: number;
  skipHeuristicUpdate?: boolean;
};

/**
 * Recompute local heuristic/combined scores across a batch of articles and
 * auto-hide any non-exempt articles matching strong negative preference memory.
 * Returns the set of newly auto-hidden article IDs.
 */
export function applyPreferenceModelToArticles(
  articleIds: string[],
  options: ApplyPreferenceModelBatchOptions = {},
): Set<string> {
  const uniqueIds = uniqueNonEmptyIds(articleIds);
  if (uniqueIds.length === 0) return new Set();

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  if (options.skipHeuristicUpdate) {
    const hasNegativeMemory = db
      .prepare(
        "SELECT 1 FROM user_preference_memory WHERE polarity = 'negative' LIMIT 1",
      )
      .get();
    if (!hasNegativeMemory) return new Set();

    const exemptIds = getAutoHideExemptArticleIds(uniqueIds, db);
    const candidateIds = uniqueIds.filter((id) => !exemptIds.has(id));
    if (!candidateIds.length) return new Set();

    const rows = loadBatchScoringRowsByIds(candidateIds, db);
    if (!rows.length) return new Set();
    const preferenceStates = computePreferenceStatesFromContexts(rows, now, db);
    return autoHideScoredRowsBatch(rows, preferenceStates, db, now);
  }

  const rows = loadBatchScoringRowsByIds(uniqueIds, db);
  if (!rows.length) return new Set();

  const { updates, preferenceStates } = computeLoadedArticleScores(rows, {
    now,
    db,
  });
  persistCalculatedArticleScores(updates, db);
  return autoHideScoredRowsBatch(rows, preferenceStates, db, now);
}

export function applyPreferenceModelToArticle(
  articleId: string,
  options: { now?: number; db?: Database.Database } = {},
): void {
  applyPreferenceModelToArticles([articleId], options);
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
        SELECT ${BATCH_SCORING_SELECT_COLUMNS}
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
        WHERE a.feed_id IN (SELECT value FROM json_each(?))
          AND f.enabled = 1
          AND a.cleared_at IS NULL
          AND COALESCE(a.hidden, 0) = 0
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
      `,
    )
    .all(JSON.stringify(uniqueFeedIds)) as BatchScoringRow[];

  if (!rows.length) {
    return { reconciledCount: 0, hiddenIds: new Set() };
  }

  const { updates, preferenceStates } = computeLoadedArticleScores(rows, {
    now,
    db,
  });
  persistCalculatedArticleScores(updates, db);
  const hiddenIds = autoHideScoredRowsBatch(rows, preferenceStates, db, now);
  return { reconciledCount: rows.length, hiddenIds };
}

export type ReconcileAutoHiddenOptions = {
  featureKeys?: Iterable<string>;
  excludeArticleIds?: Iterable<string>;
  allowUnhide?: boolean;
  feedIds?: string[];
  now?: number;
  db?: Database.Database;
  skipScoreUpdate?: boolean;
};

export function reconcileAutoHiddenArticlesWithDetails(
  options?: ReconcileAutoHiddenOptions,
): {
  unhiddenArticleIds: string[];
  retractedProtectedArticleIds: string[];
} {
  const filterFeatures =
    options?.featureKeys !== undefined ? new Set(options.featureKeys) : null;
  if (filterFeatures !== null && filterFeatures.size === 0) {
    return { unhiddenArticleIds: [], retractedProtectedArticleIds: [] };
  }

  const scopedFeedIds =
    options?.feedIds !== undefined
      ? [...new Set(options.feedIds.map((id) => id.trim()).filter(Boolean))]
      : null;
  if (scopedFeedIds !== null && scopedFeedIds.length === 0) {
    return { unhiddenArticleIds: [], retractedProtectedArticleIds: [] };
  }

  const db = options?.db ?? getDb();
  const allowUnhide = options?.allowUnhide ?? true;
  const excludeIds = new Set(options?.excludeArticleIds ?? []);

  const rawCandidates = (
    scopedFeedIds
      ? db
          .prepare(
            `
            SELECT a.id, a.read, a.saved, a.hidden, a.rejected, a.thumbs_up, a.thumbs_down, a.cleared_at
            FROM articles a
            JOIN feeds f ON f.id = a.feed_id
            WHERE a.feed_id IN (SELECT value FROM json_each(?))
              AND f.enabled = 1
              AND EXISTS (
                SELECT 1 FROM user_interactions ui
                WHERE ui.article_id = a.id
                  AND ${buildActiveModelAutoHidePredicateSql('ui')}
              )
          `,
          )
          .all(JSON.stringify(scopedFeedIds))
      : db
          .prepare(
            `
            SELECT a.id, a.read, a.saved, a.hidden, a.rejected, a.thumbs_up, a.thumbs_down, a.cleared_at
            FROM articles a
            WHERE EXISTS (
              SELECT 1 FROM user_interactions ui
              WHERE ui.article_id = a.id
                AND ${buildActiveModelAutoHidePredicateSql('ui')}
            )
          `,
          )
          .all()
  ) as AutoHideFlagsRow[];

  if (!rawCandidates.length) {
    return { unhiddenArticleIds: [], retractedProtectedArticleIds: [] };
  }

  let candidates = rawCandidates;
  if (filterFeatures !== null) {
    const candidateFeatures = getPreferenceFeatureKeysForArticles(
      rawCandidates.map((row) => row.id),
      db,
    );
    candidates = rawCandidates.filter((row) =>
      [...(candidateFeatures.get(row.id) || [])].some((key) =>
        filterFeatures.has(key),
      ),
    );
    if (!candidates.length) {
      return { unhiddenArticleIds: [], retractedProtectedArticleIds: [] };
    }
  }

  const candidateIds = candidates.map((row) => row.id);
  const explicitlyHidden = getExplicitlyHiddenArticleIds(candidateIds, db);
  const openHidden = getOpenHiddenArticleIds(candidateIds, db);
  const restoreHistoryProtected = collectRestoreProtectedArticleIds(
    candidateIds,
    db,
  );

  const retractedProtectedArticleIds: string[] = [];
  const protectedEvalIds: string[] = [];
  const evalIds: string[] = [];
  const forceUnhideIds: string[] = [];

  for (const row of candidates) {
    // Already-visible articles cannot remain model-hidden; retract stale markers.
    if (!row.hidden) {
      retractedProtectedArticleIds.push(row.id);
      continue;
    }

    // If hide attribution is currently overlaid by rejection, feed clear,
    // manual hide, or hide-on-open, never unhide the article here; only
    // retract the underlying preference_model marker when unhiding is allowed
    // and the model would no longer auto-hide it (so undoing an overlaid hide
    // preserves preference_model attribution when still warranted).
    if (
      row.rejected ||
      row.thumbs_down ||
      row.cleared_at !== null ||
      explicitlyHidden.has(row.id) ||
      openHidden.has(row.id)
    ) {
      if (allowUnhide && !excludeIds.has(row.id)) {
        if (
          row.read ||
          row.saved ||
          row.thumbs_up ||
          restoreHistoryProtected.has(row.id)
        ) {
          retractedProtectedArticleIds.push(row.id);
        } else {
          protectedEvalIds.push(row.id);
        }
      }
      continue;
    }

    if (!allowUnhide || excludeIds.has(row.id)) {
      continue;
    }

    if (
      row.read ||
      row.saved ||
      row.thumbs_up ||
      restoreHistoryProtected.has(row.id)
    ) {
      forceUnhideIds.push(row.id);
      continue;
    }

    evalIds.push(row.id);
  }

  const now = options?.now ?? Date.now();
  const stateLookupIds = [...evalIds, ...protectedEvalIds];
  const prefStates = stateLookupIds.length
    ? getPreferenceStatesForArticles(stateLookupIds, now, db)
    : new Map<string, PreferenceState>();
  for (const id of protectedEvalIds) {
    const state = prefStates.get(id);
    if (!state || !shouldAutoHideFromPreferenceState(state)) {
      retractedProtectedArticleIds.push(id);
    }
  }
  const unhiddenArticleIds = [
    ...forceUnhideIds,
    ...evalIds.filter((id) => {
      const state = prefStates.get(id);
      return !state || !shouldAutoHideFromPreferenceState(state);
    }),
  ];

  if (!unhiddenArticleIds.length && !retractedProtectedArticleIds.length) {
    return { unhiddenArticleIds: [], retractedProtectedArticleIds: [] };
  }

  const applyReconciliation = () => {
    const allRetractArticleIds = [
      ...unhiddenArticleIds,
      ...retractedProtectedArticleIds,
    ];
    forEachChunk(allRetractArticleIds, SQLITE_IN_CHUNK_SIZE, (chunk) => {
      db.prepare(
        `UPDATE user_interactions
         SET metadata = ${interactionSetMetadataSql(['undone_at'])}
         WHERE article_id IN (${chunk.map(() => '?').join(', ')})
           AND ${buildActiveModelAutoHidePredicateSql()}`,
      ).run(now, ...chunk);
    });

    if (unhiddenArticleIds.length > 0) {
      if (options?.skipScoreUpdate) {
        forEachChunk(unhiddenArticleIds, SQLITE_IN_CHUNK_SIZE, (chunk) => {
          db.prepare(
            `UPDATE articles
             SET hidden = 0,
                 hidden_at = NULL,
                 state_version = state_version + 1,
                 updated_at = ?
             WHERE id IN (${chunk.map(() => '?').join(', ')})`,
          ).run(now, ...chunk);
        });
      } else {
        const unhiddenRows = loadBatchScoringRowsByIds(
          unhiddenArticleIds,
          db,
        ).map((row) => ({ ...row, hidden: 0 }));
        const { updates } = computeLoadedArticleScores(unhiddenRows, {
          now,
          db,
        });
        persistCalculatedArticleScores(updates, db, { unhideAt: now });
      }
    }
  };

  if (db.inTransaction) {
    applyReconciliation();
  } else {
    db.transaction(applyReconciliation).immediate();
  }

  return { unhiddenArticleIds, retractedProtectedArticleIds };
}

export function reconcileAutoHiddenArticles(
  options?: ReconcileAutoHiddenOptions,
): number {
  return reconcileAutoHiddenArticlesWithDetails(options).unhiddenArticleIds
    .length;
}

type LatestHideDecisionRow = {
  article_id: string;
  interaction_type: string;
  is_auto: number;
  reason: string | null;
};

function selectLatestHideDecisionsByArticle(
  articleIds: readonly string[],
  filterMode: 'explicit_only' | 'non_model',
  db: Database.Database = getDb(),
): LatestHideDecisionRow[] {
  const actionList = HIDE_DECISION_ACTIONS.map((a) => `'${a}'`).join(', ');
  const hideFilterClause =
    filterMode === 'explicit_only'
      ? `interaction_type != 'hide' OR COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0`
      : `interaction_type != 'hide'
         OR COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0
         OR COALESCE(${interactionMetadataFieldSql('reason')}, '') != 'preference_model'`;
  return selectByIdsInChunks<LatestHideDecisionRow>(
    articleIds,
    (placeholders) => `
      SELECT article_id, interaction_type, is_auto, reason
      FROM (
        SELECT article_id, interaction_type,
               COALESCE(${interactionMetadataFieldSql('auto')}, 0) AS is_auto,
               ${interactionMetadataFieldSql('reason')} AS reason,
               ROW_NUMBER() OVER (
                 PARTITION BY article_id
                 ORDER BY timestamp DESC, rowid DESC
               ) AS rn
        FROM user_interactions
        WHERE article_id IN (${placeholders})
          AND interaction_type IN (${actionList})
          AND (${hideFilterClause})
          AND ${interactionActiveSql()}
      )
      WHERE rn = 1
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
}

function collectHideDecisionArticleIds(
  articleIds: readonly string[],
  filterMode: 'explicit_only' | 'non_model',
  db: Database.Database,
  predicate: (row: LatestHideDecisionRow) => boolean = (row) =>
    row.interaction_type === 'hide',
): Set<string> {
  const matched = new Set<string>();
  for (const row of selectLatestHideDecisionsByArticle(
    articleIds,
    filterMode,
    db,
  )) {
    if (predicate(row)) {
      matched.add(row.article_id);
    }
  }
  return matched;
}

export function getExplicitlyHiddenArticleIds(
  articleIds: string[],
  db: Database.Database = getDb(),
): Set<string> {
  return collectHideDecisionArticleIds(articleIds, 'explicit_only', db);
}

export function hasExplicitHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  const state = db
    .prepare(
      buildLatestHideInteractionSubquery({
        articleIdExpr: '?',
        actions: HIDE_DECISION_ACTIONS,
      }),
    )
    .get(articleId) as { interaction_type: string } | undefined;

  return state?.interaction_type === 'hide';
}

export function getArticleHideReasonsMap(
  articleIds: string[],
  db: Database.Database = getDb(),
): Map<string, ArticleHideReason> {
  const rows = selectByIdsInChunks<{
    id: string;
    hide_reason: ArticleHideReason | null;
  }>(
    articleIds,
    (placeholders) => `
      SELECT a.id, ${buildArticleHideReasonSql('a')} AS hide_reason
      FROM articles a
      WHERE a.id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
  const reasons = new Map<string, ArticleHideReason>();
  for (const row of rows) {
    if (row.hide_reason) {
      reasons.set(row.id, row.hide_reason);
    }
  }
  return reasons;
}

export function getArticleHideReason(
  articleId: string,
  db: Database.Database = getDb(),
): ArticleHideReason | null {
  return getArticleHideReasonsMap([articleId], db).get(articleId) ?? null;
}

export function getOpenHiddenArticleIds(
  articleIds: string[],
  db: Database.Database = getDb(),
): Set<string> {
  return collectHideDecisionArticleIds(
    articleIds,
    'non_model',
    db,
    (row) =>
      row.interaction_type === 'hide' &&
      Number(row.is_auto) !== 0 &&
      row.reason !== 'preference_model',
  );
}

export function hasActiveHideOnOpen(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  return getOpenHiddenArticleIds([articleId], db).has(articleId);
}

/**
 * Return article IDs whose hidden state is backed by feed clearing, an active
 * manual hide, or an active hide-on-open (as opposed to model-only auto-hide,
 * rejection-only hide, or stale hidden=1 without an active hide decision).
 */
export function getActivelyHiddenArticleIds(
  articleIds: string[],
  db: Database.Database = getDb(),
): Set<string> {
  const activelyHidden = collectHideDecisionArticleIds(
    articleIds,
    'non_model',
    db,
  );
  for (const row of selectByIdsInChunks<{ id: string }>(
    articleIds,
    (placeholders) => `
      SELECT id FROM articles
      WHERE id IN (${placeholders}) AND cleared_at IS NOT NULL
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  )) {
    activelyHidden.add(row.id);
  }
  return activelyHidden;
}

export function hasActiveHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  return getActivelyHiddenArticleIds([articleId], db).has(articleId);
}

function computeHeuristicScoreValue(
  article: {
    read: number;
    saved: number;
    thumbs_up: number;
    thumbs_down: number;
  },
  explicitlyHidden: boolean,
  adjustment: number,
): number {
  const score =
    HEURISTIC_BASE_SCORE +
    (article.read ? HEURISTIC_READ_BONUS : 0) +
    (article.saved ? HEURISTIC_SAVED_BONUS : 0) +
    (article.thumbs_up ? HEURISTIC_THUMBS_UP_BONUS : 0) -
    (article.thumbs_down ? HEURISTIC_THUMBS_DOWN_PENALTY : 0) -
    (explicitlyHidden ? HEURISTIC_EXPLICIT_HIDE_PENALTY : 0) +
    adjustment;
  return clamp(score, 0, 100);
}

export function calculateHeuristicScore(
  articleId: string,
  options: { now?: number; db?: Database.Database } = {},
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

  if (!article) return HEURISTIC_BASE_SCORE;

  const preferenceState = getPreferenceStateForArticle(articleId, options);
  return computeHeuristicScoreValue(
    article,
    hasExplicitHide(articleId, db),
    preferenceState.adjustment,
  );
}

export function updateHeuristicScore(
  articleId: string,
  options: { now?: number; db?: Database.Database } = {},
): void {
  const db = options.db ?? getDb();
  const score = calculateHeuristicScore(articleId, options);
  db.prepare('UPDATE articles SET heuristic_score = ? WHERE id = ?').run(
    score,
    articleId,
  );
  refreshCombinedScore(articleId, db);
}

export type CalculatedArticleScore = {
  id: string;
  heuristicScore: number;
  combinedScore: number | null;
};

type BatchScoringRow = ArticleContext &
  AutoHideFlagColumns & {
    jev_score: number | null;
    has_ai_analysis: number;
    ai_relevance_score: number;
    quality_score: number;
    novelty_score: number;
  };

const BATCH_SCORING_SELECT_COLUMNS = `
  a.id,
  COALESCE(a.read, 0) AS read,
  COALESCE(a.saved, 0) AS saved,
  COALESCE(a.hidden, 0) AS hidden,
  COALESCE(a.rejected, 0) AS rejected,
  COALESCE(a.thumbs_up, 0) AS thumbs_up,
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
  COALESCE(am.signals, '[]') AS ai_signals
`;

function loadBatchScoringRowsByIds(
  articleIds: readonly string[],
  db: Database.Database,
): BatchScoringRow[] {
  return selectByIdsInChunks<BatchScoringRow>(
    articleIds,
    (placeholders) => `
      SELECT ${BATCH_SCORING_SELECT_COLUMNS}
      FROM articles a
      LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
      WHERE a.id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
}

function computeLoadedArticleScores(
  rows: readonly BatchScoringRow[],
  options: {
    interactionsCleared?: boolean;
    now: number;
    db: Database.Database;
  },
): {
  updates: CalculatedArticleScore[];
  preferenceStates: Map<string, PreferenceState>;
} {
  if (!rows.length) {
    return { updates: [], preferenceStates: new Map() };
  }

  const explicitlyHidden = options.interactionsCleared
    ? new Set<string>()
    : getExplicitlyHiddenArticleIds(
        rows.map((row) => row.id),
        options.db,
      );
  const preferenceStates = computePreferenceStatesFromContexts(
    rows,
    options.now,
    options.db,
  );

  const updates: CalculatedArticleScore[] = [];
  for (const row of rows) {
    const preferenceState = preferenceStates.get(row.id) ?? {
      adjustment: 0,
      totalNegativeEvidence: 0,
    };
    const heuristicScore = computeHeuristicScoreValue(
      row,
      explicitlyHidden.has(row.id),
      preferenceState.adjustment,
    );
    const combinedScore = computeCombinedScoreFromRow(heuristicScore, row);
    updates.push({ id: row.id, heuristicScore, combinedScore });
  }

  return { updates, preferenceStates };
}

function persistCalculatedArticleScores(
  updates: readonly CalculatedArticleScore[],
  db: Database.Database,
  options?: { unhideAt?: number },
): void {
  if (!updates.length) return;
  const isRecoveryUnhide = options?.unhideAt !== undefined;
  const cteName = isRecoveryUnhide ? 'recovered' : 'scores';
  const unhideAssignment = isRecoveryUnhide
    ? 'hidden = 0, hidden_at = NULL, state_version = state_version + 1, updated_at = ?, '
    : '';
  forEachChunk(updates, 200, (chunk) => {
    const valuesSql = chunk.map(() => '(?, ?, ?)').join(', ');
    const scoreParams = chunk.flatMap((u) => [
      u.id,
      u.heuristicScore,
      u.combinedScore,
    ]);
    const params = isRecoveryUnhide
      ? [...scoreParams, options.unhideAt]
      : scoreParams;
    db.prepare(
      `WITH ${cteName}(id, heuristic_score, combined_score) AS (
         VALUES ${valuesSql}
       )
       UPDATE articles
       SET ${unhideAssignment}heuristic_score = ${cteName}.heuristic_score,
           combined_score = ${cteName}.combined_score
       FROM ${cteName}
       WHERE articles.id = ${cteName}.id`,
    ).run(...params);
  });
}

function autoHideScoredRowsBatch(
  rows: readonly BatchScoringRow[],
  preferenceStates: Map<string, PreferenceState>,
  db: Database.Database,
  now: number,
): Set<string> {
  const autoHideCandidates: string[] = [];
  for (const row of rows) {
    if (isRowFlagExemptFromAutoHide(row)) continue;
    const prefState = preferenceStates.get(row.id);
    if (prefState && shouldAutoHideFromPreferenceState(prefState)) {
      autoHideCandidates.push(row.id);
    }
  }
  if (!autoHideCandidates.length) return new Set();

  const exemptIds = collectRestoreProtectedArticleIds(autoHideCandidates, db);
  const idsToHide = autoHideCandidates.filter((id) => !exemptIds.has(id));
  if (!idsToHide.length) return new Set();

  const applyAutoHide = (): Set<string> => {
    const newlyHiddenIds: string[] = [];
    forEachChunk(idsToHide, SQLITE_IN_CHUNK_SIZE, (chunk) => {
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
      }
    });

    if (newlyHiddenIds.length > 0) {
      insertInteractionsBatch(
        newlyHiddenIds.map((articleId) => ({
          articleId,
          interactionType: 'hide',
          timestamp: now,
          metadata: '{"auto":true,"reason":"preference_model"}',
        })),
        db,
      );
      forEachChunk(newlyHiddenIds, SQLITE_IN_CHUNK_SIZE, (chunk) => {
        db.prepare(
          `DELETE FROM ranking_refresh_queue
           WHERE article_id IN (${chunk.map(() => '?').join(', ')})`,
        ).run(...chunk);
      });
    }
    return new Set(newlyHiddenIds);
  };

  return db.inTransaction
    ? applyAutoHide()
    : db.transaction(applyAutoHide).immediate();
}

/**
 * Compute heuristic_score and combined_score for a batch of articles without
 * mutating the database, allowing callers to combine or persist updates in one pass.
 */
export function calculateHeuristicScoresForArticles(
  articleIds: string[],
  options: {
    interactionsCleared?: boolean;
    now?: number;
    db?: Database.Database;
  } = {},
): CalculatedArticleScore[] {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return [];

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const rows = loadBatchScoringRowsByIds(uniqueIds, db);
  if (!rows.length) return [];

  return computeLoadedArticleScores(rows, {
    interactionsCleared: options.interactionsCleared,
    now,
    db,
  }).updates;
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

  const updates = calculateHeuristicScoresForArticles(uniqueIds, { now, db });
  persistCalculatedArticleScores(updates, db);
}

export function rebuildArticleHeuristicScores(): number {
  const db = getDb();
  const articleIds = db.prepare('SELECT id FROM articles').all() as Array<{
    id: string;
  }>;
  const rebuild = db.transaction(() => {
    updateHeuristicScores(articleIds.map((article) => article.id));
  });
  rebuild();
  return articleIds.length;
}
