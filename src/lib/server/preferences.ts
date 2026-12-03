import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import {
  buildActiveModelAutoHidePredicateSql,
  buildLatestHideInteractionSubquery,
  EXPLICIT_HIDE_DECISION_ACTIONS,
  forEachChunk,
  insertInteractionsBatch,
  interactionActiveSql,
  interactionMetadataFieldSql,
  interactionSetMetadataSql,
  markInteractionsUndone,
  parseInteractionMetadata,
  selectByIdsInChunks,
} from '#lib/server/interaction-helpers.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import crypto from 'node:crypto';
import { parseJsonTextArray } from '#lib/server/normalization.ts';
import {
  computeCombinedScoreFromRow,
  DEFAULT_HEURISTIC_SCORE,
  refreshCombinedScore,
  type CombinedScoreRow,
} from '#lib/server/scoring.ts';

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

export const HEURISTIC_BASE_SCORE = DEFAULT_HEURISTIC_SCORE;
export const HEURISTIC_READ_BONUS = 2;
export const HEURISTIC_SAVED_BONUS = 10;
export const HEURISTIC_THUMBS_UP_BONUS = 25;
export const HEURISTIC_THUMBS_DOWN_PENALTY = 20;
export const HEURISTIC_EXPLICIT_HIDE_PENALTY = 10;

const AUTO_HIDE_EXEMPT_ACTIONS_SQL =
  "'restore', 'unhide', 'unreject', 'boost', 'thumbs_up'";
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

const SQLITE_IN_CHUNK_SIZE = 400;

function getArticleContext(
  articleId: string,
  db: Database.Database = getDb(),
): ArticleContext | undefined {
  return getArticleContexts([articleId], db).get(articleId);
}

function getArticleContexts(
  articleIds: string[],
  db: Database.Database = getDb(),
): Map<string, ArticleContext> {
  const result = new Map<string, ArticleContext>();
  // SQLite builds commonly cap bound parameters at 999. Keep each query below
  // that limit even when this helper is reused by a larger maintenance task.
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
  for (const row of rows) {
    result.set(row.id, row);
  }
  return result;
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

function getDecayMultiplier(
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

function getUnclampedDecayedStrength(
  strength: number,
  lastReinforced: number,
  now = Date.now(),
): number {
  if (!lastReinforced || !Number.isFinite(lastReinforced)) {
    return Math.max(0, strength);
  }
  return Math.max(0, strength * getDecayMultiplier(lastReinforced, now));
}

export function getDecayedStrength(
  strength: number,
  lastReinforced: number,
  options?: { decayMissingFromEpoch?: boolean },
): number {
  const decayMissingFromEpoch = Boolean(options?.decayMissingFromEpoch);
  if (
    !decayMissingFromEpoch &&
    (!lastReinforced || !Number.isFinite(lastReinforced))
  ) {
    return strength;
  }
  const normalizedStrength =
    decayMissingFromEpoch && !Number.isFinite(strength) ? 0 : strength;
  return Math.max(
    0,
    Math.min(
      1,
      normalizedStrength *
        getDecayMultiplier(lastReinforced, Date.now(), decayMissingFromEpoch),
    ),
  );
}

type StoredPreferenceRow = {
  type: string;
  label: string;
  polarity: string;
  strength: number;
  evidence_count: number;
  last_reinforced: number;
};

function batchUpdatePreferenceRows(
  rows: Array<{
    id: string;
    strength: number;
    evidence_count: number;
    last_reinforced: number;
  }>,
  db: Database.Database,
): void {
  forEachChunk(rows, 150, (chunk) => {
    const valuesSql = chunk.map(() => '(?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.strength,
      row.evidence_count,
      row.last_reinforced,
    ]);
    db.prepare(
      `WITH updates(id, strength, evidence_count, last_reinforced) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_preference_memory
       SET strength = updates.strength,
           evidence_count = updates.evidence_count,
           last_reinforced = updates.last_reinforced
       FROM updates
       WHERE user_preference_memory.id = updates.id`,
    ).run(...params);
  });
}

function queryPreferenceRowsByFeaturePairs<Row>(
  columnsSql: string,
  pairs: ReadonlyArray<readonly [string, string]>,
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

function loadPreferenceRowsByFeaturePairs(
  pairs: ReadonlyArray<readonly [string, string]>,
  db: Database.Database = getDb(),
): Map<string, StoredPreferenceRow[]> {
  const prefRowsByKey = new Map<string, StoredPreferenceRow[]>();
  const rows = queryPreferenceRowsByFeaturePairs<StoredPreferenceRow>(
    'type, label, polarity, strength, evidence_count, last_reinforced',
    pairs,
    '',
    db,
  );
  for (const row of rows) {
    const key = `${row.type}|${row.label}`;
    const list = prefRowsByKey.get(key);
    if (list) list.push(row);
    else prefRowsByKey.set(key, [row]);
  }
  return prefRowsByKey;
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
  options: { now?: number; db?: Database.Database } = {},
): string[] {
  const { changedFeatureKeys, deltasByItem } =
    updatePreferenceMemoryFromInteractions([{ articleId, type }], options);
  if (capturedDeltas && deltasByItem[0]?.length) {
    capturedDeltas.push(...deltasByItem[0]);
  }
  return changedFeatureKeys;
}

/** Batch preference memory updates across multiple article interactions. */
export function updatePreferenceMemoryFromInteractions(
  items: Array<{ articleId: string; type: InteractionType }>,
  options: { now?: number; db?: Database.Database } = {},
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

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const contexts = getArticleContexts(
    activeItems.map((item) => item.articleId),
    db,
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

  type StoredPrefRowWithMeta = {
    id: string;
    type: string;
    label: string;
    polarity: 'positive' | 'negative';
    strength: number;
    evidence_count: number;
    last_reinforced: number;
    created_at: number;
  };
  type MutablePrefRow = StoredPrefRowWithMeta & {
    isNew: boolean;
    isDirty: boolean;
  };

  const pairs = [...uniqueFeaturePairs.values()];
  const prefByTriple = new Map<string, MutablePrefRow>();
  const existingRows = queryPreferenceRowsByFeaturePairs<StoredPrefRowWithMeta>(
    'id, type, label, polarity, strength, evidence_count, last_reinforced, created_at',
    pairs,
    'ORDER BY strength DESC',
    db,
  );
  for (const row of existingRows) {
    const tripleKey = `${row.type}\0${row.label}\0${row.polarity}`;
    if (!prefByTriple.has(tripleKey)) {
      prefByTriple.set(tripleKey, {
        ...row,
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
      const decayed = getUnclampedDecayedStrength(
        existing.strength || 0,
        existing.last_reinforced,
        now,
      );
      const strength = Math.max(0, decayed + delta);
      existing.strength = strength;
      existing.evidence_count = (existing.evidence_count || 0) + 1;
      existing.last_reinforced = now;
      existing.isDirty = true;
      return { preferenceId: existing.id, delta: strength - decayed };
    }

    const strength = Math.max(0.02, delta);
    const preferenceId = crypto.randomUUID();
    prefByTriple.set(tripleKey, {
      id: preferenceId,
      type,
      label,
      polarity,
      strength,
      evidence_count: 1,
      last_reinforced: now,
      created_at: now,
      isNew: true,
      isDirty: true,
    });
    return { preferenceId, delta: strength };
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
      const recordFeatureDelta = (
        polarity: 'positive' | 'negative',
        baseDelta: number,
      ): void => {
        if (!baseDelta) return;
        const update = applyUpsert(
          feature.type,
          feature.label,
          polarity,
          baseDelta * feature.weight,
        );
        itemDeltas.push({
          preferenceId: update.preferenceId,
          type: feature.type,
          label: feature.label,
          polarity,
          delta: update.delta,
        });
      };
      recordFeatureDelta('negative', item.negativeDelta);
      recordFeatureDelta('positive', item.positiveDelta);
    }
  }

  const toInsert: MutablePrefRow[] = [];
  const toUpdate: MutablePrefRow[] = [];
  for (const entry of prefByTriple.values()) {
    if (!entry.isDirty) continue;
    if (entry.isNew) toInsert.push(entry);
    else toUpdate.push(entry);
  }

  forEachChunk(toInsert, 80, (chunk) => {
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((row) => [
      row.id,
      row.label,
      row.type,
      row.polarity,
      row.strength,
      row.evidence_count,
      row.last_reinforced,
      '',
      row.created_at,
    ]);
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES ${valuesSql}`,
    ).run(...params);
  });

  batchUpdatePreferenceRows(toUpdate, db);

  return { changedFeatureKeys: [...changedFeatureKeys], deltasByItem };
}

/** Remove the preference contribution captured on one operation's interaction. */
export function reversePreferenceMemoryDeltas(
  value: unknown,
  interactionTimestamp: number,
  options: { now?: number; db?: Database.Database } = {},
): string[] {
  return reversePreferenceMemoryDeltasBatch(
    [{ deltas: value, timestamp: interactionTimestamp }],
    options,
  );
}

/** Batch-reverse preference contributions across multiple undone interactions. */
export function reversePreferenceMemoryDeltasBatch(
  events: Array<{ deltas: unknown; timestamp: number }>,
  options: { now?: number; db?: Database.Database } = {},
): string[] {
  const parsedEvents: Array<{
    deltas: PreferenceMemoryDelta[];
    timestamp: number;
  }> = [];
  const candidateIds = new Set<string>();

  for (const event of events) {
    if (!Array.isArray(event.deltas)) continue;
    const valid: PreferenceMemoryDelta[] = [];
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

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  type CandidatePreferenceRow = {
    id: string;
    type: string;
    label: string;
    polarity: string;
    strength: number;
    evidence_count: number;
    last_reinforced: number;
  };
  const existingById = new Map<string, CandidatePreferenceRow>();

  const existingRows = selectByIdsInChunks<CandidatePreferenceRow>(
    [...candidateIds],
    (placeholders) =>
      `SELECT id, type, label, polarity, strength, evidence_count, last_reinforced
       FROM user_preference_memory
       WHERE id IN (${placeholders})`,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
  for (const row of existingRows) {
    existingById.set(row.id, { ...row });
  }

  const reversedFeatureKeys = new Set<string>();
  const idsToDelete = new Set<string>();
  const idsToUpdate = new Set<string>();

  for (const event of parsedEvents) {
    const ageDays = Math.max(
      0,
      (now - event.timestamp) / (24 * 60 * 60 * 1000),
    );
    const decayFactor = Math.pow(0.5, ageDays / DECAY_HALF_LIFE_DAYS);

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
      const currentStrength = getUnclampedDecayedStrength(
        existing.strength || 0,
        existing.last_reinforced,
        now,
      );
      const remainingStrength = Math.max(
        0,
        currentStrength - delta.delta * decayFactor,
      );
      if (remainingEvidence === 0) {
        existingById.delete(existing.id);
        idsToUpdate.delete(existing.id);
        idsToDelete.add(existing.id);
      } else {
        existing.strength = Math.max(0.02, remainingStrength);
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
  batchUpdatePreferenceRows(updateList, db);

  return [...reversedFeatureKeys];
}

export type RetractableInteractionEvent = {
  id: string;
  timestamp: number;
  metadata: string | null;
};

export function retractInteractionEvents(
  events: readonly RetractableInteractionEvent[],
  now: number,
  undoOperationId?: string,
  db: Database.Database = getDb(),
): string[] {
  if (!events.length) return [];
  const reversedKeys = reversePreferenceMemoryDeltasBatch(
    events.map((event) => ({
      deltas: parseInteractionMetadata(event.metadata).preference_deltas,
      timestamp: Number(event.timestamp),
    })),
    { now, db },
  );
  markInteractionsUndone(
    events.map((event) => event.id),
    now,
    undoOperationId,
    db,
  );
  return reversedKeys;
}

export function retractActiveInteractions(input: {
  articleId: string;
  interactionTypes: readonly string[];
  excludeAuto?: boolean;
  undoOperationId?: string;
  now?: number;
  db?: Database.Database;
}): string[] {
  if (!input.interactionTypes.length) return [];
  const db = input.db ?? getDb();
  const now = input.now ?? Date.now();
  const placeholders = input.interactionTypes.map(() => '?').join(', ');
  const autoClause =
    input.excludeAuto === false
      ? ''
      : `\n         AND COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0`;
  const rows = db
    .prepare(
      `SELECT id, timestamp, metadata FROM user_interactions
       WHERE article_id = ?
         AND interaction_type IN (${placeholders})${autoClause}
         AND ${interactionActiveSql('metadata', 'is_null')}
       ORDER BY rowid ASC`,
    )
    .all(
      input.articleId,
      ...input.interactionTypes,
    ) as RetractableInteractionEvent[];
  return retractInteractionEvents(rows, now, input.undoOperationId, db);
}

function computePreferenceStateFromFeatures(
  features: Feature[],
  prefRowsByKey: Map<string, StoredPreferenceRow[]>,
  now: number,
): PreferenceState {
  if (!features.length) return { adjustment: 0, totalNegativeEvidence: 0 };

  const byFeature = new Map<
    string,
    {
      posContribution: number;
      negContribution: number;
      posDecayedEvidence: number;
      negDecayedEvidence: number;
    }
  >();

  for (const feature of features) {
    const key = `${feature.type}|${feature.label}`;
    const weight = feature.weight;
    if (!weight) continue;
    const rows = prefRowsByKey.get(key);
    if (!rows?.length) continue;

    const current = byFeature.get(key) || {
      posContribution: 0,
      negContribution: 0,
      posDecayedEvidence: 0,
      negDecayedEvidence: 0,
    };
    for (const row of rows) {
      const decayMultiplier = getDecayMultiplier(row.last_reinforced || 0, now);
      const decayedStrength = Math.max(
        0,
        Math.min(1, Number(row.strength || 0) * decayMultiplier),
      );
      const decayedEvidence =
        Math.max(0, Number(row.evidence_count || 0)) * decayMultiplier;
      const contribution = weight * decayedStrength;
      if (row.polarity === 'negative') {
        current.negContribution += contribution;
        current.negDecayedEvidence += decayedEvidence;
      } else if (row.polarity === 'positive') {
        current.posContribution += contribution;
        current.posDecayedEvidence += decayedEvidence;
      }
    }
    byFeature.set(key, current);
  }

  let signal = 0;
  let totalNegativeEvidence = 0;
  for (const item of byFeature.values()) {
    signal += item.posContribution - item.negContribution;
    if (item.negContribution > item.posContribution) {
      const effectiveNegativeEvidence = Math.max(
        0,
        item.negDecayedEvidence - item.posDecayedEvidence,
      );
      totalNegativeEvidence = Math.max(
        totalNegativeEvidence,
        effectiveNegativeEvidence,
      );
    }
  }

  const adjustment = Math.max(-25, Math.min(25, Math.round(signal * 8)));
  return { adjustment, totalNegativeEvidence };
}

export function getPreferenceStateForArticle(
  articleId: string,
  options: { now?: number; db?: Database.Database } = {},
): PreferenceState {
  const db = options.db ?? getDb();
  const ctx = getArticleContext(articleId, db);
  if (!ctx) return { adjustment: 0, totalNegativeEvidence: 0 };

  const now = options.now ?? Date.now();
  const features = extractFeatures(ctx);
  if (!features.length) return { adjustment: 0, totalNegativeEvidence: 0 };

  const prefRowsByKey = loadPreferenceRowsByFeaturePairs(
    features.map((feature) => [feature.type, feature.label] as const),
    db,
  );
  return computePreferenceStateFromFeatures(features, prefRowsByKey, now);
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
      'SELECT read, saved, hidden, rejected, thumbs_up, thumbs_down FROM articles WHERE id = ?',
    )
    .get(articleId) as
    | {
        read: number;
        saved: number;
        hidden: number;
        rejected: number;
        thumbs_up: number;
        thumbs_down: number;
      }
    | undefined;
  if (
    !article ||
    article.read ||
    article.saved ||
    article.hidden ||
    article.rejected ||
    article.thumbs_up ||
    article.thumbs_down
  ) {
    return true;
  }

  const restoredInteraction = db
    .prepare(
      `SELECT 1 FROM user_interactions
       WHERE article_id = ?
         AND interaction_type IN (${AUTO_HIDE_EXEMPT_ACTIONS_SQL})
         AND ${interactionActiveSql()}
       LIMIT 1`,
    )
    .get(articleId);
  if (restoredInteraction) return true;

  const restoredHistory = db
    .prepare(
      `SELECT 1 FROM article_state_history
       WHERE article_id = ?
         AND action IN (${AUTO_HIDE_EXEMPT_ACTIONS_SQL})
         AND undone_at IS NULL
       LIMIT 1`,
    )
    .get(articleId);
  return Boolean(restoredHistory);
}

export type ApplyPreferenceModelBatchOptions = {
  db?: Database.Database;
  now?: number;
};

export function applyPreferenceModelToArticle(
  articleId: string,
  options: ApplyPreferenceModelBatchOptions = {},
): void {
  const { db = getDb(), now = Date.now() } = options;
  updateHeuristicScore(articleId, { now, db });
  if (isArticleExemptFromAutoHide(articleId, db)) return;
  const prefState = getPreferenceStateForArticle(articleId, { now, db });

  if (shouldAutoHideFromPreferenceState(prefState)) {
    const updated = db
      .prepare(
        'UPDATE articles SET hidden = 1, hidden_at = COALESCE(hidden_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0',
      )
      .run(now, now, articleId);
    if (updated.changes > 0) {
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        crypto.randomUUID(),
        articleId,
        'hide',
        now,
        '{"auto":true,"reason":"preference_model"}',
      );
    }
  }
}

/**
 * Batch-recompute heuristic and combined scores for candidate articles and
 * auto-hide unread non-exempt candidates whose preference state crosses the
 * negative threshold. Returns the set of newly auto-hidden article IDs.
 */
export function applyPreferenceModelToArticles(
  articleIds: string[],
  options: ApplyPreferenceModelBatchOptions = {},
): Set<string> {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return new Set();

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  const { rows, preferenceStates } = scoreArticlesBatch(uniqueIds, db, now);
  if (!rows.length) return new Set();

  return autoHideScoredArticlesBatch(rows, preferenceStates, db, now);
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
               COALESCE(a.thumbs_down, 0) AS thumbs_down,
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

  const preferenceStates = scoreLoadedArticlesBatch(rows, db, now);
  const hiddenIds = autoHideScoredArticlesBatch(
    rows,
    preferenceStates,
    db,
    now,
  );
  return { reconciledCount: rows.length, hiddenIds };
}

export function reconcileAutoHiddenArticles(
  options: {
    feedIds?: string[];
    now?: number;
    db?: Database.Database;
    skipScoreUpdate?: boolean;
  } = {},
): number {
  const db = options.db ?? getDb();
  const scopedFeedIds = options.feedIds
    ? [...new Set(options.feedIds.map((id) => id.trim()).filter(Boolean))]
    : null;
  if (scopedFeedIds && scopedFeedIds.length === 0) return 0;

  const candidateColumns = `
    a.id,
    COALESCE(a.read, 0) AS read,
    COALESCE(a.saved, 0) AS saved,
    0 AS hidden,
    COALESCE(a.rejected, 0) AS rejected,
    COALESCE(a.thumbs_up, 0) AS thumbs_up,
    COALESCE(a.thumbs_down, 0) AS thumbs_down,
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
            AND ${buildActiveModelAutoHidePredicateSql('ui')}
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
              AND a.cleared_at IS NULL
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
            WHERE a.cleared_at IS NULL
              AND a.hidden = 1
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              ${autoHideExistsClause}
          `,
          )
          .all()
  ) as BatchScoringRow[];

  if (!candidates.length) return 0;

  const now = options.now ?? Date.now();
  const explicitlyHidden = getExplicitlyHiddenArticleIds(
    candidates.map((row) => row.id),
    db,
  );
  const eligibleRows = candidates.filter(
    (row) => !explicitlyHidden.has(row.id),
  );
  if (!eligibleRows.length) return 0;

  const preferenceStates = computePreferenceStatesBatch(eligibleRows, db, now);

  const unhiddenRows: BatchScoringRow[] = [];
  for (const row of eligibleRows) {
    const prefState = preferenceStates.get(row.id);
    if (prefState && shouldAutoHideFromPreferenceState(prefState)) continue;
    unhiddenRows.push(row);
  }
  if (!unhiddenRows.length) return 0;

  const unhiddenIds = unhiddenRows.map((row) => row.id);

  const runForUnhiddenChunks = (
    buildSql: (placeholders: string) => string,
  ): void => {
    forEachChunk(unhiddenIds, SQLITE_IN_CHUNK_SIZE, (chunk) => {
      db.prepare(buildSql(chunk.map(() => '?').join(', '))).run(now, ...chunk);
    });
  };

  if (options.skipScoreUpdate) {
    runForUnhiddenChunks(
      (placeholders) =>
        `UPDATE articles
         SET hidden = 0,
             hidden_at = NULL,
             state_version = state_version + 1,
             updated_at = ?
         WHERE id IN (${placeholders})`,
    );
  } else {
    forEachChunk(unhiddenRows, 200, (chunk) => {
      const valuesSql = chunk.map(() => '(?, ?, ?)').join(', ');
      const params = chunk.flatMap((row) => {
        const { heuristicScore, combinedScore } = computeBatchArticleScore(
          row,
          preferenceStates.get(row.id),
          false,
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
    });
  }

  runForUnhiddenChunks(
    (placeholders) =>
      `UPDATE user_interactions
       SET metadata = ${interactionSetMetadataSql(['undone_at'])}
       WHERE article_id IN (${placeholders})
         AND ${buildActiveModelAutoHidePredicateSql()}`,
  );

  return unhiddenRows.length;
}

export function getExplicitlyHiddenArticleIds(
  articleIds: string[],
  db: Database.Database = getDb(),
): Set<string> {
  const result = new Set<string>();
  const actionList = EXPLICIT_HIDE_DECISION_ACTIONS.map(
    (action) => `'${action}'`,
  ).join(', ');
  const rows = selectByIdsInChunks<{
    article_id: string;
    interaction_type: string;
  }>(
    articleIds,
    (placeholders) => `
      SELECT article_id, interaction_type
      FROM (
        SELECT article_id, interaction_type,
               ROW_NUMBER() OVER (
                 PARTITION BY article_id
                 ORDER BY timestamp DESC, rowid DESC
               ) AS rn
        FROM user_interactions
        WHERE article_id IN (${placeholders})
          AND interaction_type IN (${actionList})
          AND (interaction_type != 'hide' OR COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0)
          AND ${interactionActiveSql()}
      )
      WHERE rn = 1
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
  for (const row of rows) {
    if (row.interaction_type === 'hide') {
      result.add(row.article_id);
    }
  }
  return result;
}

export function hasExplicitHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  const state = db
    .prepare(
      buildLatestHideInteractionSubquery({
        articleIdExpr: '?',
        actions: EXPLICIT_HIDE_DECISION_ACTIONS,
      }),
    )
    .get(articleId) as { interaction_type: string } | undefined;

  return state?.interaction_type === 'hide';
}

function computeHeuristicScoreValue(
  flags: {
    read: number | boolean;
    saved: number | boolean;
    thumbs_up: number | boolean;
    thumbs_down: number | boolean;
  },
  isExplicitlyHidden: boolean,
  adjustment: number,
): number {
  const score =
    HEURISTIC_BASE_SCORE +
    (flags.read ? HEURISTIC_READ_BONUS : 0) +
    (flags.saved ? HEURISTIC_SAVED_BONUS : 0) +
    (flags.thumbs_up ? HEURISTIC_THUMBS_UP_BONUS : 0) -
    (flags.thumbs_down ? HEURISTIC_THUMBS_DOWN_PENALTY : 0) -
    (isExplicitlyHidden ? HEURISTIC_EXPLICIT_HIDE_PENALTY : 0) +
    adjustment;
  return Math.max(0, Math.min(100, score));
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
  options: ApplyPreferenceModelBatchOptions = {},
): void {
  const targetDb = options.db ?? getDb();
  const score = calculateHeuristicScore(articleId, options);
  targetDb
    .prepare('UPDATE articles SET heuristic_score = ? WHERE id = ?')
    .run(score, articleId);
  refreshCombinedScore(articleId, targetDb);
}

type BatchScoringRow = ArticleContext &
  CombinedScoreRow & {
    read: number;
    saved: number;
    hidden: number;
    rejected: number;
    thumbs_up: number;
    thumbs_down: number;
  };

function computePreferenceStatesBatch(
  contexts: ArticleContext[],
  db: Database.Database,
  now: number,
): Map<string, PreferenceState> {
  const preferenceStates = new Map<string, PreferenceState>();
  if (!contexts.length) return preferenceStates;

  const featuresByArticle = new Map<string, Feature[]>();
  const uniqueFeaturePairs = new Map<string, [string, string]>();
  for (const ctx of contexts) {
    const features = extractFeatures(ctx);
    featuresByArticle.set(ctx.id, features);
    for (const feature of features) {
      uniqueFeaturePairs.set(`${feature.type}|${feature.label}`, [
        feature.type,
        feature.label,
      ]);
    }
  }

  const prefRowsByKey = loadPreferenceRowsByFeaturePairs(
    [...uniqueFeaturePairs.values()],
    db,
  );

  for (const ctx of contexts) {
    const features = featuresByArticle.get(ctx.id) || [];
    preferenceStates.set(
      ctx.id,
      computePreferenceStateFromFeatures(features, prefRowsByKey, now),
    );
  }

  return preferenceStates;
}

function computeBatchArticleScore(
  row: BatchScoringRow,
  preferenceState: PreferenceState | undefined,
  isExplicitlyHidden: boolean,
): { heuristicScore: number; combinedScore: number | null } {
  const heuristicScore = computeHeuristicScoreValue(
    row,
    isExplicitlyHidden,
    preferenceState?.adjustment ?? 0,
  );
  const combinedScore = computeCombinedScoreFromRow(heuristicScore, row);
  return { heuristicScore, combinedScore };
}

function scoreLoadedArticlesBatch(
  rows: BatchScoringRow[],
  db: Database.Database,
  now: number,
): Map<string, PreferenceState> {
  if (!rows.length) return new Map();

  const explicitlyHidden = getExplicitlyHiddenArticleIds(
    rows.map((row) => row.id),
    db,
  );
  const preferenceStates = computePreferenceStatesBatch(rows, db, now);

  const updates = rows.map((row) => {
    const { heuristicScore, combinedScore } = computeBatchArticleScore(
      row,
      preferenceStates.get(row.id),
      explicitlyHidden.has(row.id),
    );
    return { id: row.id, heuristicScore, combinedScore };
  });

  forEachChunk(updates, 200, (chunk) => {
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
  });

  return preferenceStates;
}

function autoHideScoredArticlesBatch(
  rows: BatchScoringRow[],
  preferenceStates: Map<string, PreferenceState>,
  db: Database.Database,
  now: number,
): Set<string> {
  const hiddenIds = new Set<string>();
  const autoHideCandidates: string[] = [];
  for (const row of rows) {
    if (
      row.read ||
      row.saved ||
      row.hidden ||
      row.rejected ||
      row.thumbs_up ||
      row.thumbs_down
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
  forEachChunk(autoHideCandidates, SQLITE_IN_CHUNK_SIZE, (chunk) => {
    const placeholders = chunk.map(() => '?').join(', ');

    const restoredInteractions = db
      .prepare(
        `SELECT DISTINCT article_id
         FROM user_interactions
         WHERE article_id IN (${placeholders})
           AND interaction_type IN (${AUTO_HIDE_EXEMPT_ACTIONS_SQL})
           AND ${interactionActiveSql()}`,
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
           AND action IN (${AUTO_HIDE_EXEMPT_ACTIONS_SQL})
           AND undone_at IS NULL`,
      )
      .all(...chunk) as Array<{ article_id: string }>;
    for (const row of restoredHistory) {
      exemptIds.add(row.article_id);
    }
  });

  const idsToHide = autoHideCandidates.filter((id) => !exemptIds.has(id));
  if (!idsToHide.length) return hiddenIds;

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
      hiddenIds.add(row.id);
    }
  });

  insertInteractionsBatch(
    newlyHiddenIds.map((articleId) => ({
      articleId,
      interactionType: 'hide',
      timestamp: now,
      metadata: '{"auto":true,"reason":"preference_model"}',
    })),
    db,
  );

  return hiddenIds;
}

function scoreArticlesBatch(
  uniqueIds: string[],
  db: Database.Database,
  now: number,
): {
  rows: BatchScoringRow[];
  preferenceStates: Map<string, PreferenceState>;
} {
  const rows = selectByIdsInChunks<BatchScoringRow>(
    uniqueIds,
    (placeholders) => `
      SELECT a.id, a.read, a.saved, COALESCE(a.hidden, 0) AS hidden,
             COALESCE(a.rejected, 0) AS rejected, a.thumbs_up, a.thumbs_down,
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
      WHERE a.id IN (${placeholders})
    `,
    [],
    SQLITE_IN_CHUNK_SIZE,
    db,
  );
  if (!rows.length) return { rows, preferenceStates: new Map() };

  const preferenceStates = scoreLoadedArticlesBatch(rows, db, now);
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
  const rebuild = db.transaction(() => {
    updateHeuristicScores(articleIds.map((article) => article.id));
  });
  rebuild();
  return articleIds.length;
}
