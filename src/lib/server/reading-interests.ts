import type Database from 'better-sqlite3';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import {
  normalizeToken,
  preferenceTerms,
} from '#lib/server/preference-terms.ts';

export const READING_INTEREST_MODE = 'reading_interest_mode';
export type ReadingInterestMode = 'reading' | 'highlights' | 'off';

export function getReadingInterestMode(
  db: Database.Database,
): ReadingInterestMode {
  const mode = db
    .prepare('SELECT value FROM app_settings WHERE key=?')
    .pluck()
    .get(READING_INTEREST_MODE);
  return mode === 'highlights' || mode === 'off' ? mode : 'reading';
}

const DAY = 86_400_000;
const LOOKBACK = 90 * DAY;
const DEEP_READ_RATIO = 0.75;
// Explicit actions also train persistent preferences. Give each strong story
// the same extra support here, including one opened and read in depth.
const STRONG_CHOICE = 1.3;
const MAX_EVENTS = 320;
const RESERVED_DECISIONS = 64;
const SCAN_LIMIT = 2 * MAX_EVENTS;
const MAX_ARTICLES = 224;
const SIGNAL = new Map([
  ['open', 1],
  ['save', STRONG_CHOICE],
  ['thumbs_up', STRONG_CHOICE],
  ['boost', STRONG_CHOICE],
  ['hide', 0],
  ['thumbs_down', -1.5],
]);

type ReadingItem = {
  id: string;
  title: string;
  summary: string;
  categories: string;
};

type Event = {
  article_id: string;
  interaction_type: string;
  timestamp: number;
  metadata: string | null;
};

type Choice = {
  id: string;
  value: number;
  at: number;
  latestPositive: number;
  latestDismissal: number;
};

function strongerChoice(choice: Choice, prior: Choice): boolean {
  return (
    (choice.value <= 0
      ? choice.value < prior.value
      : prior.value > 0 && choice.value > prior.value) ||
    (choice.value === prior.value &&
      (choice.at > prior.at ||
        (choice.at === prior.at && choice.id < prior.id)))
  );
}

// Keep the most recent timestamps separately from the strongest signal.
// A stronger but older action can expire before a weaker one.
function mergeChoice(prior: Choice | undefined, choice: Choice): Choice {
  if (!prior) return choice;
  return {
    ...(strongerChoice(choice, prior) ? choice : prior),
    latestPositive: Math.max(prior.latestPositive, choice.latestPositive),
    latestDismissal: Math.max(prior.latestDismissal, choice.latestDismissal),
  };
}

type StoryRef = { id: string; story_key: string };

export type ReadingInterests = {
  terms: Map<string, number>;
  evidence: Set<string>;
  confidence: number;
  evidenceStories: Set<string>;
  reprints: Set<string>;
};

// Preserve word order, numbers and punctuation so a new installment or an
// updated lead can still benefit from the reader's interest in this subject.
function reprintKey(item: ReadingItem): string {
  const visible = (text: string) =>
    stripHtml(text).normalize('NFKC').toLowerCase();
  const title = visible((item.title || '').slice(0, 4096));
  return (
    title &&
    JSON.stringify([title, visible((item.summary || '').slice(0, 600))])
  );
}

// Read a bounded slice of the manual feedback index. A story contributes
// at most one label. Bulk read, passive visibility and automatic actions
// provide no evidence of interest.
function recentChoices(
  db: Database.Database,
  now: number,
): Map<string, Choice> {
  const rows = db
    .prepare(
      `
    SELECT article_id, interaction_type, timestamp, metadata
      FROM user_interactions
     WHERE timestamp BETWEEN ? AND ?
       AND +interaction_type IN ('open','save','thumbs_up','boost','hide','thumbs_down')
       AND CASE WHEN json_valid(metadata) = 1 AND (metadata ->> '$.auto') IS NOT NULL
                THEN (metadata ->> '$.auto') ELSE 0 END = 0
     ORDER BY timestamp DESC, rowid DESC
     LIMIT ?`,
    )
    .iterate(now - LOOKBACK, now, SCAN_LIMIT) as Iterable<Event>;
  const opens: Choice[] = [];
  const decisions: Choice[] = [];
  const forgotten = new Set<string>();
  for (const row of rows) {
    const { article_id: id, interaction_type: type, timestamp: at } = row;
    const value = SIGNAL.get(type);
    if (forgotten.has(id) || value === undefined) continue;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(row.metadata || 'null');
    } catch {
      continue;
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.auto)
      continue;
    // An older delta-free open must not resurrect a manually forgotten
    // interest. A fresh action after deletion can teach it again.
    if (
      meta.training_reset_at ||
      (Array.isArray(meta.reading_interest_exclusions) &&
        meta.reading_interest_exclusions.length) ||
      (Array.isArray(meta.archived_preference_deltas) &&
        meta.archived_preference_deltas.length)
    ) {
      forgotten.add(id);
      continue;
    }
    // During a burst of opens, look farther back for explicit decisions.
    // Always process reset and deletion markers first, even on skipped opens.
    if (type === 'open' && opens.length + decisions.length >= MAX_EVENTS)
      continue;
    if (
      meta.undone_at ||
      meta.preference_suppressed ||
      !Array.isArray(meta.preference_deltas) ||
      meta.preference_deltas.some((d: { reversed?: boolean }) => d?.reversed)
    )
      continue;
    const bucket = type === 'open' ? opens : decisions;
    bucket.push({
      id,
      value,
      at,
      latestPositive: value > 0 ? at : -Infinity,
      latestDismissal: value <= 0 ? at : -Infinity,
    });
    if (
      opens.length + decisions.length >= MAX_EVENTS &&
      decisions.length >= RESERVED_DECISIONS
    )
      break;
  }
  // Displace only the oldest opens when we need the reserved slots.
  const choices = new Map<string, Choice>();
  for (const choice of [
    ...decisions,
    ...opens.slice(0, MAX_EVENTS - decisions.length),
  ]) {
    choices.set(choice.id, mergeChoice(choices.get(choice.id), choice));
  }
  return choices;
}

function storyChoices(
  db: Database.Database,
  now: number,
  choices: Map<string, Choice>,
) {
  const chosenStories = new Map<string, Choice>();
  if (choices.size < 3) return chosenStories;
  const chosenRows = db
    .prepare(
      `
    SELECT a.id, a.story_key FROM json_each(?) ids
    CROSS JOIN articles a ON a.id = ids.value WHERE a.fetched_at <= ?
  `,
    )
    .all(JSON.stringify([...choices.keys()]), now) as StoryRef[];
  for (const row of chosenRows) {
    const key = row.story_key;
    chosenStories.set(
      key,
      mergeChoice(chosenStories.get(key), choices.get(row.id)!),
    );
  }
  return chosenStories;
}

type Depth = {
  reading_progress_ratio: number | null;
  reading_checkpoint_updated_at: number | null;
  highlighted_at: number | null;
};

// One covering index seek per sampled article, regardless of highlight count.
// Notes, selected text and review activity are never part of the profile.
const DEPTH_COLUMNS = `a.reading_progress_ratio, a.reading_checkpoint_updated_at`;
const LATEST_HIGHLIGHT = `
  (SELECT created_at FROM article_highlights WHERE article_id=a.id AND created_at <= ?
   ORDER BY created_at DESC LIMIT 1) AS highlighted_at`;

function articleDepth(db: Database.Database, id: string, now: number) {
  return db
    .prepare(
      `SELECT ${DEPTH_COLUMNS}, ${LATEST_HIGHLIGHT} FROM articles a WHERE a.id=?`,
    )
    .get(now, id) as Depth;
}

function isDeepRead(row: Depth, openedAt: number, now: number) {
  return (
    (row.highlighted_at != null && row.highlighted_at >= openedAt) ||
    ((row.reading_progress_ratio ?? 0) >= DEEP_READ_RATIO &&
      row.reading_checkpoint_updated_at != null &&
      row.reading_checkpoint_updated_at >= openedAt &&
      row.reading_checkpoint_updated_at <= now)
  );
}

function activeOpen(db: Database.Database, id: string, now: number) {
  const choices = recentChoices(db, now);
  const choice = choices.get(id);
  if (choice?.value !== 1) return;
  const positives = [...storyChoices(db, now, choices).values()].filter(
    (c) => c.value > 0,
  );
  if (positives.length >= 3 && positives.some((c) => c.id === id))
    return choice;
}

/** Check before insertion or after deletion, with the changed highlight absent. */
export function highlightDepthChanged(
  db: Database.Database,
  id: string,
  createdAt: number,
  now: number,
): boolean {
  if (
    createdAt > now ||
    createdAt < now - LOOKBACK ||
    getReadingInterestMode(db) !== 'highlights'
  )
    return false;
  const open = activeOpen(db, id, now);
  return (
    !!open &&
    createdAt >= open.at &&
    !isDeepRead(articleDepth(db, id, now), open.at, now)
  );
}

/** Avoid scheduling a library pass for a passive scroll or a superseded open. */
export function readingDepthChanged(
  db: Database.Database,
  id: string,
  previous:
    | {
        reading_progress_ratio: number | null;
        reading_checkpoint_updated_at: number | null;
      }
    | undefined,
  next: { ratio: number; updatedAt: number },
  now: number,
): boolean {
  const previousAt = previous?.reading_checkpoint_updated_at;
  const wasDeep =
    (previous?.reading_progress_ratio ?? 0) >= DEEP_READ_RATIO &&
    previousAt != null &&
    previousAt <= now;
  const isDeep = next.ratio >= DEEP_READ_RATIO && next.updatedAt <= now;
  if (!wasDeep && !isDeep) return false;
  // Repeated deep checkpoints only matter if the reader opened the article again.
  if (
    wasDeep &&
    isDeep &&
    !db
      .prepare(
        `SELECT 1 FROM user_interactions WHERE interaction_type='open'
     AND article_id=? AND timestamp > ? AND timestamp <= ? LIMIT 1`,
      )
      .get(id, previousAt, next.updatedAt)
  )
    return false;

  const mode = getReadingInterestMode(db);
  if (mode === 'off') return false;
  const open = activeOpen(db, id, now);
  if (
    !open ||
    (wasDeep && previousAt >= open.at) === (isDeep && next.updatedAt >= open.at)
  )
    return false;
  if (mode !== 'highlights') return true;
  const { highlighted_at } = articleDepth(db, id, now);
  return highlighted_at == null || highlighted_at < open.at;
}

/** Next effective label expiry, or the first time a dormant profile can activate. */
export function nextReadingInterestExpiry(
  db: Database.Database,
  now: number,
  decayAt = Infinity,
): number | null {
  if (getReadingInterestMode(db) === 'off') return null;
  const choices = [...storyChoices(db, now, recentChoices(db, now)).values()];
  const positives = choices.filter((c) => c.value > 0).length;
  if (positives >= 3)
    return Math.min(
      decayAt,
      Math.min(...choices.map((c) => c.at)) + LOOKBACK + 1,
    );

  // A story can contribute from the expiry of its last dismissal until
  // its newest positive expires. Process losses before gains at equal times.
  const changes: { at: number; delta: number }[] = [];
  for (const { latestPositive, latestDismissal } of choices) {
    if (latestPositive <= latestDismissal) continue;
    if (latestDismissal !== -Infinity)
      changes.push({ at: latestDismissal, delta: 1 });
    changes.push({ at: latestPositive, delta: -1 });
  }
  let count = positives;
  for (const { at, delta } of changes.sort(
    (a, b) => a.at - b.at || a.delta - b.delta,
  )) {
    count += delta;
    if (count >= 3) return at + LOOKBACK + 1;
  }
  return null;
}

function itemTerms(
  item: ReadingItem,
  ignoreSummary = false,
): Map<string, number> {
  // One vote per term per story. Repetition in the lead adds no weight
  // to words already in the title.
  const terms = new Map<string, number>();
  if (!ignoreSummary) {
    for (const word of preferenceTerms((item.summary || '').slice(0, 600), 48))
      terms.set(word, 0.45);
  }
  for (const word of preferenceTerms(item.title || '', 16)) terms.set(word, 1);
  for (const tag of parseJsonTextArray(item.categories, 5)) {
    const category = normalizeToken(tag.slice(0, 128));
    if (category) terms.set('topic:' + category, 1);
  }
  return terms;
}

export type DeletedInterest = {
  type: string;
  label: string;
  original_id: string;
  archived_at: number;
};

function interestCutoffs(targets: Iterable<DeletedInterest>, now: number) {
  const cutoffs = new Map<string, DeletedInterest>();
  for (const target of targets) {
    const { type, label, archived_at } = target;
    if (
      archived_at < now - LOOKBACK ||
      (type !== 'topic' && type !== 'phrase' && type !== 'entity')
    )
      continue;
    const prefix = type + ':';
    if (!label.startsWith(prefix)) continue;
    // Match exact tokens only. A compound entity does not forget each word.
    const word = label.slice(prefix.length);
    if (!word) continue;
    for (const term of [word, 'topic:' + word]) {
      if ((cutoffs.get(term)?.archived_at ?? -Infinity) < archived_at)
        cutoffs.set(term, target);
    }
  }
  return cutoffs;
}

/**
 * Match manual choices independently of active deltas. A prior archive or
 * training reset can remove even the empty array from a restorable event.
 * When permanently clearing multiple archives, one matching opaque ID
 * suffices to keep that event excluded.
 */
export function* readingExclusionsForDeletedPreferences(
  db: Database.Database,
  targets: DeletedInterest[],
  now: number,
) {
  const cutoffs = interestCutoffs(targets, now);
  if (!cutoffs.size) return;

  const rows = db
    .prepare(
      `
    SELECT ui.id AS interaction_id, ui.timestamp, ui.metadata, a.id,
           substr(a.title,1,4096) AS title, substr(a.summary,1,600) AS summary, a.categories
    FROM user_interactions ui CROSS JOIN articles a ON a.id = ui.article_id
    WHERE ui.timestamp BETWEEN ? AND ?
      AND +ui.interaction_type IN ('open','save','thumbs_up','boost','thumbs_down')
      AND CASE WHEN json_valid(ui.metadata) = 1 AND (ui.metadata ->> '$.auto') IS NOT NULL
               THEN (ui.metadata ->> '$.auto') ELSE 0 END = 0`,
    )
    .iterate(now - LOOKBACK, now) as Iterable<
    ReadingItem & {
      interaction_id: string;
      timestamp: number;
      metadata: string | null;
    }
  >;
  // Tokenize each story once even if it has many interactions. Individual
  // actions after the last matching cutoff can still teach the term.
  const matches = new Map<string, DeletedInterest | null>();
  for (const row of rows) {
    let match = matches.get(row.id);
    if (match === undefined) {
      match = null;
      for (const term of itemTerms(row).keys()) {
        const target = cutoffs.get(term);
        if (target && (!match || target.archived_at > match.archived_at))
          match = target;
      }
      matches.set(row.id, match);
    }
    if (match && row.timestamp <= match.archived_at) {
      yield {
        id: row.interaction_id,
        metadata: row.metadata,
        prefId: match.original_id,
      };
    }
  }
}

type Sample = ReadingItem & StoryRef & Depth;

// Ingestion and feedback each run several scoring passes synchronously in
// one SQLite transaction. Share a lazily built snapshot for exactly that
// operation. Never cache a reader's choices across writes, undo or rollback.
let snapshot:
  { db: Database.Database; profile?: ReadingInterests | null } | undefined;

export function withReadingInterestSnapshot<T>(
  db: Database.Database,
  run: () => T,
): T {
  const outer = snapshot;
  snapshot = { db };
  try {
    return run();
  } finally {
    snapshot = outer;
  }
}

export function buildReadingInterests(
  db: Database.Database,
  now: number,
): ReadingInterests | null {
  if (snapshot?.db === db && snapshot.profile !== undefined)
    return snapshot.profile;
  const profile = readInterests(db, now);
  if (snapshot?.db === db) snapshot.profile = profile;
  return profile;
}

function readInterests(
  db: Database.Database,
  now: number,
): ReadingInterests | null {
  const mode = getReadingInterestMode(db);
  if (mode === 'off') return null;
  const choices = recentChoices(db, now);
  if ([...choices.values()].filter((c) => c.value > 0).length < 3) return null;
  const chosenStories = storyChoices(db, now, choices);
  const positives = [...chosenStories.values()].filter((c) => c.value > 0);
  if (positives.length < 3) return null;
  const last = Math.max(...positives.map((c) => c.at));
  // Use the publication index to bound work even for large libraries. Only
  // articles already in the catalog by the last decision count as background.
  const rows = db
    .prepare(
      `
    WITH recent AS MATERIALIZED (
      SELECT id, fetched_at FROM articles
       WHERE COALESCE(published_at, fetched_at) BETWEEN ? AND ?
         AND fetched_at <= ?
       ORDER BY COALESCE(published_at, fetched_at) DESC LIMIT ?
    ), sample AS (
      SELECT id FROM recent
      UNION SELECT value FROM json_each(?)
    )
    SELECT a.id, substr(a.title, 1, 4096) AS title, substr(a.summary, 1, 600) AS summary,
           a.categories, a.story_key, ${DEPTH_COLUMNS},
           ${mode === 'highlights' ? LATEST_HIGHLIGHT : 'NULL AS highlighted_at'}
      FROM sample CROSS JOIN articles a ON a.id = sample.id
     WHERE a.fetched_at <= ?`,
    )
    .all(
      now - LOOKBACK,
      last,
      last,
      MAX_ARTICLES,
      JSON.stringify([...choices.keys()]),
      ...(mode === 'highlights' ? [now] : []),
      now,
    ) as Sample[];
  if (!rows.length) return null;

  // One representative per exact story. Prefer the strongest active choice,
  // with dismissals taking precedence just as they do for a single article.
  const stories = new Map<string, Sample>();
  for (const row of rows) {
    const key = row.story_key;
    const previous = stories.get(key);
    const choice = choices.get(row.id);
    const prior = previous && choices.get(previous.id);
    if (!previous || (choice && (!prior || strongerChoice(choice, prior)))) {
      stories.set(key, row);
    }
  }
  const storyRows = [...stories.values()];

  // Older installations did not mark delta-free events at deletion. Honor
  // existing archive cutoffs for those terms while still allowing new choices.
  const archive = db
    .prepare(
      `
    SELECT original_id,label,type,archived_at FROM user_preference_memory_archive
     WHERE archive_reason = 'user_deleted' AND archived_at BETWEEN ? AND ?
       AND type IN ('phrase','topic','entity')`,
    )
    .iterate(now - LOOKBACK, now) as Iterable<DeletedInterest>;
  const cutoffs = interestCutoffs(archive, now);
  const counts = new Map<
    string,
    { df: number; background: number; selected: number }
  >();
  let selections = 0;
  let positiveCount = 0;
  const evidence = new Set<string>();
  const reprints = new Set<string>();
  for (const row of storyRows) {
    const choice = choices.get(row.id);
    let value = 0;
    if (choice?.value) {
      const completed = choice.value === 1 && isDeepRead(row, choice.at, now);
      value =
        (completed ? STRONG_CHOICE : choice.value) *
        2 ** ((choice.at - now) / (45 * DAY));
      evidence.add(row.id);
      if (value > 0) {
        positiveCount++;
        selections += Math.min(1, value);
      }
    }
    let distinctWords = 0;
    let remember = value > 0;
    for (const [term, weight] of itemTerms(row)) {
      if (!term.startsWith('topic:')) distinctWords++;
      const count = counts.get(term) || { df: 0, background: 0, selected: 0 };
      count.df++;
      count.background += weight;
      if (choice && choice.at > (cutoffs.get(term)?.archived_at ?? -Infinity))
        count.selected += value * weight;
      else remember = false;
      counts.set(term, count);
    }
    // Avoid treating short recurring headings as copies. Categories can
    // differ between feeds and do not make a headline more distinctive.
    if (remember && distinctWords >= 5) {
      const key = reprintKey(row);
      if (key) reprints.add(key);
    }
  }
  if (positiveCount < 3) return null;
  // Contrast selected stories with the reader's own subscriptions. Unopened
  // stories estimate term frequency, they are never stored as dislikes.
  const rate = Math.min(0.5, (selections + 1) / (storyRows.length + 5));
  const terms = new Map<string, number>();
  for (const [term, count] of counts) {
    if (count.df >= storyRows.length * 0.8) continue;
    const residual = count.selected - rate * count.background;
    if (residual <= 0) continue;
    terms.set(
      term,
      residual / Math.sqrt(count.df + (term.startsWith('topic:') ? 8 : 4)),
    );
  }
  return {
    terms,
    evidence,
    evidenceStories: new Set(chosenStories.keys()),
    reprints,
    confidence: Math.min(1, selections / 5),
  };
}

// This is a ranking signal only. It never contributes to auto-hiding or
// permanent preference memory, nor is the text profile sent to a provider.
export function readingInterestAdjustment(
  item: ReadingItem & StoryRef,
  profile: ReadingInterests | null,
  ignoreSummary = false,
  matches?: Map<string, number>,
): number {
  if (!profile || profile.evidence.has(item.id)) return 0;
  let score = 0;
  const terms = itemTerms(item, ignoreSummary);
  for (const [term, weight] of terms) {
    score += (profile.terms.get(term) ?? 0) * weight;
  }
  if (score <= 0 || profile.evidenceStories.has(item.story_key)) return 0;
  if (
    !ignoreSummary &&
    profile.reprints.size &&
    profile.reprints.has(reprintKey(item))
  )
    return 0;
  // Quantize to hundredths so tiny age changes don't churn score history.
  const adjustment =
    Math.round(Math.min(6, 3 * profile.confidence * score) * 100) / 100;
  // Expose matches only for a real bonus, after self and reprint checks.
  if (matches && adjustment > 0) {
    for (const [term, weight] of terms) {
      const impact = (profile.terms.get(term) ?? 0) * weight;
      if (impact > 0) matches.set(term, impact);
    }
  }
  return adjustment;
}
