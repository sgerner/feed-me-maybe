import type Database from 'better-sqlite3';
import type { RelatedReadingItem } from '#lib/related-reading.ts';
import { PUBLICATION_CLOCK_SKEW_MS } from '#lib/publication-freshness.ts';
import { stripHtml, stripHtmlPrefix } from './normalization.ts';
import { preferenceTerms } from './preference-terms.ts';
import { effectiveScoreExpression } from './ranking.ts';
import { excludeSavedPagesFeedSql } from './saved-pages.ts';

const DAY = 86_400_000;

export type RelatedStory = {
  id: string;
  title: string;
  summary: string;
  story_key: string;
  feed_id: string;
  feed_title: string;
  published_at: number | null;
  fetched_at: number;
  score: number;
};
// Look on both sides of an older story, including updates since it was read.
// Keep the query independent of FTS tokenization, body length and library size.
const PER_SIDE = 384;
const WINDOW_MS = 45 * DAY;
const LEAD_WEIGHT = 0.45;
const LIMIT = 3;

function words(story: RelatedStory) {
  const result = new Map<string, number>();
  const summary = story.summary.slice(0, 2048);
  const lead = summary.includes('<')
    ? stripHtmlPrefix(summary, 480)
    : summary.slice(0, 480);
  for (const term of preferenceTerms(lead, 32)) result.set(term, LEAD_WEIGHT);
  for (const term of preferenceTerms(story.title, 16)) result.set(term, 1);
  return result;
}

function headlineKey(title: string) {
  return stripHtml(title)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .trim();
}

function published(story: RelatedStory, now: number) {
  return story.published_at != null &&
    story.published_at <= now + PUBLICATION_CLOCK_SKEW_MS
    ? story.published_at
    : null;
}

// An inflection can corroborate another title match. A common prefix
// (for example "elect" in "electric" and "election") is insufficient.
function sharedInflection(
  query: Map<string, number>,
  other: Map<string, number>,
) {
  for (const [word, w] of query) {
    if (w !== 1 || other.get(word) === 1 || !/^[a-z]{5,}$/.test(word)) continue;
    for (const [term, v] of other) {
      if (v !== 1 || query.get(term) === 1) continue;
      const [base, variant] =
        term.length > word.length ? [word, term] : [term, word];
      if (
        base.length >= 5 &&
        variant.startsWith(base) &&
        /^(?:s|es|ed|ing)$/.test(variant.slice(base.length))
      )
        return true;
    }
  }
  return false;
}

/** Local text similarity with a floor before reading preferences are considered. */
export function selectRelatedReading(
  seed: RelatedStory,
  candidates: RelatedStory[],
  now: number,
): RelatedReadingItem[] {
  const query = words(seed);
  if (query.size < 2) return [];
  const seedTitle = headlineKey(seed.title);
  const anchorDate = published(seed, now);
  const anchorTime = anchorDate ?? seed.fetched_at;

  const frequency = new Map<string, number>();
  const pool = [];
  const documents = new Map<string, Set<string>>();
  for (const story of candidates) {
    if (story.id === seed.id || story.story_key === seed.story_key) continue;
    const headline = headlineKey(story.title);
    if (!headline || headline === seedTitle) continue;
    const terms = words(story);
    // One story contributes one document even when many feeds reprint it.
    const seen = documents.get(story.story_key) ?? new Set<string>();
    for (const t of terms.keys()) {
      if (!seen.has(t)) frequency.set(t, (frequency.get(t) ?? 0) + 1);
      seen.add(t);
    }
    documents.set(story.story_key, seen);
    pool.push({ story, headline, terms });
  }
  // Downweight vocabulary that occurs throughout this reader's subscriptions.
  // Repeated navigation or feed boilerplate should not qualify as a subject.
  const size = documents.size;
  if (!size) return [];
  const unseen = size < 12 ? 1 : Math.log(2 * (size + 1));
  const rare = new Set<string>();
  for (const [term, count] of frequency) {
    if (size >= 96 && count <= 6 && /^\p{L}{7,}$/u.test(term)) rare.add(term);
    frequency.set(
      term,
      size < 12
        ? 1
        : count > size * 0.5
          ? 0
          : Math.log((size + 1) / (count + 0.5)),
    );
  }
  function length(terms: Map<string, number>) {
    let mass = 0;
    for (const [t, w] of terms) mass += w * w * (frequency.get(t) ?? unseen);
    return Math.sqrt(mass);
  }
  const averageLength =
    Array.from(documents.values()).reduce((n, terms) => n + terms.size, 0) /
    size;
  const seedLength = length(query);
  const matches = [];
  for (const { story, headline, terms } of pool) {
    let overlap = 0,
      shared = 0;
    let inSeedTitle = false,
      inOtherTitle = false,
      distinctive = false;
    for (const [term, weight] of query) {
      const other = terms.get(term);
      const idf = frequency.get(term);
      if (!other || !idf || !/\p{L}/u.test(term)) continue;
      if (weight === 1) inSeedTitle = true;
      if (other === 1) inOtherTitle = true;
      if (weight === 1 && other === 1 && rare.has(term)) distinctive = true;
      shared++;
      overlap += weight * other * idf;
    }
    if (!inSeedTitle || !inOtherTitle) continue;
    const at = published(story, now);
    const elapsed = Math.abs(anchorTime - (at ?? story.fetched_at));
    if (elapsed > WINDOW_MS) continue;
    const days = elapsed / DAY;
    const similarity = overlap / (seedLength * length(terms));
    if (similarity < 0.12) continue;
    // Prefer evidence in both headlines. A single common word only
    // qualifies with another inflection or a rare, long same-day match.
    if (shared < 2) {
      const sameDay =
        distinctive &&
        anchorDate !== null &&
        at !== null &&
        days <= 1 &&
        similarity >= 0.16;
      if (!sameDay && !(days <= 3 && sharedInflection(query, terms))) continue;
    }
    // BM25 length normalization on distinct words. Repetitions in
    // an RSS summary cannot manufacture additional evidence.
    const normalized =
      overlap / (1 + 1.2 * (0.25 + (0.75 * terms.size) / averageLength));
    const relevance = normalized * (0.2 + 0.8 / (1 + days));

    // Permit a small tilt for personal taste and for other sources.
    const affinity = Math.max(-50, Math.min(50, story.score - 50)) / 500;
    const score =
      relevance * (1 + affinity) * (story.feed_id === seed.feed_id ? 0.9 : 1);
    matches.push({
      story,
      headline,
      at,
      score,
      relevance,
      days,
      similarity,
      shared,
    });
  }
  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.days - b.days ||
      b.story.fetched_at - a.story.fetched_at ||
      (a.story.id < b.story.id ? 1 : a.story.id > b.story.id ? -1 : 0),
  );
  const results: RelatedReadingItem[] = [];
  const feeds = new Set<string>();
  const best = matches.reduce((peak, x) => Math.max(peak, x.relevance), 0);
  const stories = new Set<string>();
  const headlines = new Set<string>();
  // Offer different sources when available, keeping single-feed libraries useful.
  for (const diversify of [true, false]) {
    for (const {
      story,
      headline,
      at,
      relevance,
      similarity,
      shared,
    } of matches) {
      // Don't pad the panel with weak matches behind a clear winner.
      if (
        (shared === 1 && results.length > 0) ||
        (similarity < 0.3 && relevance < 0.5 * best)
      )
        continue;
      if (
        (diversify && feeds.has(story.feed_id)) ||
        stories.has(story.story_key) ||
        headlines.has(headline)
      )
        continue;
      feeds.add(story.feed_id);
      stories.add(story.story_key);
      headlines.add(headline);
      results.push({
        id: story.id,
        title: stripHtml(story.title),
        feedTitle: story.feed_title,
        publishedAt: at,
      });
      if (results.length === LIMIT) return results;
    }
  }
  return results;
}

const COLUMNS = `a.id,a.story_key,a.feed_id,COALESCE(f.title,'') AS feed_title,
  substr(COALESCE(a.title,''),1,512) AS title,
  substr(COALESCE(a.summary,''),1,2048) AS summary,
  a.published_at,a.fetched_at,${effectiveScoreExpression()} AS score`;

function neighbors(
  db: Database.Database,
  seed: RelatedStory,
  now: number,
  older: boolean,
) {
  const direction = older ? 'DESC' : 'ASC';
  const sign = older ? '<' : '>';
  // A late import may arrive months after the reporting it refers to. Use
  // the publication index for archives and the unread index for live feeds.
  const date = published(seed, now);
  const archived = date !== null && date < seed.fetched_at - DAY;
  const stamp = archived ? date : seed.fetched_at;
  const when = archived ? 'COALESCE(published_at, fetched_at)' : 'fetched_at';
  const index = archived
    ? 'idx_articles_visible_order'
    : 'idx_articles_unread_visible_fetched';
  const unread =
    'cleared_at IS NULL AND read=0 AND rejected=0 AND thumbs_down=0';
  // Limit even the index scan so a paused high-volume feed can't turn an
  // on-demand request into a walk over the full unread archive.
  const rows = db
    .prepare(
      `
    WITH nearby AS MATERIALIZED (
      SELECT id,${when} AS stamp FROM articles INDEXED BY ${index}
       WHERE hidden=0 ${archived ? '' : 'AND ' + unread}
         AND ${when} BETWEEN @from AND @until
         AND (${when},id) ${sign} (@stamp,@id)
       ORDER BY ${when} ${direction},id ${direction} LIMIT ${4 * PER_SIDE}
    )
    SELECT ${COLUMNS}
      FROM nearby n CROSS JOIN articles a ON a.id=n.id
      CROSS JOIN feeds f ON f.id=a.feed_id
     WHERE f.enabled=1 AND COALESCE(f.hide_globally,0)=0
       AND a.fetched_at<=@now
       AND a.cleared_at IS NULL AND a.read=0 AND a.rejected=0 AND a.thumbs_down=0
       AND (a.snoozed_until IS NULL OR a.snoozed_until<=@now)
       AND (f.snoozed_until IS NULL OR f.snoozed_until<=@now)
       AND ${excludeSavedPagesFeedSql('f', db)}
       AND a.story_key<>@story
     ORDER BY n.stamp ${direction},n.id ${direction} LIMIT ${PER_SIDE}
  `,
    )
    .all({
      stamp,
      id: seed.id,
      story: seed.story_key,
      now,
      from: older ? stamp - WINDOW_MS : stamp,
      until: Math.min(now, older ? stamp : stamp + WINDOW_MS),
    });
  return rows as RelatedStory[];
}

export function getRelatedReading(
  db: Database.Database,
  id: string,
  now: number,
): RelatedReadingItem[] | null {
  const snapshot = db
    .transaction(() => {
      const seed = db
        .prepare(
          `SELECT ${COLUMNS} FROM articles a JOIN feeds f ON f.id=a.feed_id WHERE a.id=?`,
        )
        .get(id) as RelatedStory | undefined;
      if (!seed) return null;
      const candidates = [
        ...neighbors(db, seed, now, true),
        ...neighbors(db, seed, now, false),
      ];
      return { seed, candidates };
    })
    .deferred();
  return snapshot
    ? selectRelatedReading(snapshot.seed, snapshot.candidates, now)
    : null;
}
