import type Database from 'better-sqlite3';
import {
  resolveArchivedPreferences,
  resolveNetPreferences,
  type ArchivedPreferenceInputRow,
  type PreferenceMemoryInputRow,
  type ResolvedNetPreference,
} from '#lib/server/preferences.ts';
import { USER_ARCHIVED_PREFERENCE_WHERE } from '#lib/server/settings.ts';
import {
  formatPreferenceLabel,
  formatPreferenceType,
} from '#lib/utils/preference-format.ts';

type GroupKey = { type: string; label: string };

/** Strongest active preferences sent per (title phrase or not) x polarity. */
export const ACTIVE_BUCKET_LIMIT = 50;
/** Newest archived preferences, or archive search matches, sent to the page. */
export const ARCHIVE_LIMIT = 50;

export type PreferenceCounts = Record<
  'primary' | 'phrase',
  Record<'positive' | 'negative', number>
>;

/**
 * The page's slice of resolveNetPreferences(all rows). Rows are streamed one (type, label)
 * group at a time and only the strongest per bucket are kept, so memory does not grow with
 * the table.
 */
export function loadStrongestPreferences(
  db: Database.Database,
  options: {
    now?: number;
    limit?: number;
    pinnedId?: string | null;
    query?: string;
  } = {},
) {
  const now = options.now ?? Date.now();
  const limit = options.limit ?? ACTIVE_BUCKET_LIMIT;
  const query = (options.query ?? '').trim().toLowerCase();
  const counts: PreferenceCounts = {
    primary: { positive: 0, negative: 0 },
    phrase: { positive: 0, negative: 0 },
  };
  // `first` (lowest rowid) breaks strength ties in table order.
  type Ranked = { item: ResolvedNetPreference; first: number };
  const compare = (a: Ranked, b: Ranked) =>
    b.item.strength - a.item.strength || a.first - b.first;
  const buckets = new Map<string, Ranked[]>();
  let pinned: Ranked | undefined;
  let matches = 0;

  let group: (PreferenceMemoryInputRow & { row: number })[] = [];
  const flush = () => {
    const [item] = resolveNetPreferences(group, { now });
    if (!item) return;
    const section = item.type === 'phrase' ? 'phrase' : 'primary';
    counts[section][item.polarity] += 1;
    const ranked = { item, first: group[0]!.row };
    const key = `${section}|${item.polarity}`;
    const top = buckets.get(key) ?? [];
    buckets.set(key, top);
    const isPinned = group.some((row) => row.id === options.pinnedId);
    const isMatch =
      !query ||
      [
        formatPreferenceLabel(item.label, item.type),
        item.label,
        formatPreferenceType(item.type, item.polarity),
        item.type,
        item.polarity,
        item.explanation,
      ].some((field) => field.toLowerCase().includes(query));
    if (isMatch) matches += 1;
    if (!isMatch) return;
    if (isPinned) pinned = ranked;
    if (top.length === limit && compare(ranked, top[limit - 1]!) > 0) return;
    top.push(ranked);
    top.sort(compare);
    if (top.length > limit) top.pop();
  };

  const rows = db
    .prepare(
      `SELECT rowid AS row, id, label, type, polarity, strength, raw_mass,
              evidence_count, last_reinforced, explanation, created_at
       FROM user_preference_memory
       ORDER BY type, label, rowid`,
    )
    .iterate() as IterableIterator<PreferenceMemoryInputRow & { row: number }>;
  for (const row of rows) {
    const head = group[0];
    if (head && (head.type !== row.type || head.label !== row.label)) {
      flush();
      group = [];
    }
    group.push(row);
  }
  flush();

  const selected = [...buckets.values()].flat();
  if (pinned && !selected.includes(pinned)) selected.push(pinned);

  const preferences = selected.sort(compare).map(({ item }) => ({
    id: item.id,
    label: item.label,
    type: item.type,
    polarity: item.polarity,
    strength: item.strength,
    evidence_count: item.evidenceCount,
    opposing_evidence_count: item.opposingEvidenceCount,
    last_reinforced: item.lastReinforced,
    explanation: item.explanation,
    created_at: item.createdAt,
    displayLabel: formatPreferenceLabel(item.label, item.type),
    displayType: formatPreferenceType(item.type, item.polarity),
  }));

  return { preferences, counts, matches };
}

/**
 * The newest archived preference groups, or the newest matching `query`, with true totals.
 * Groups are streamed so memory does not grow with the archive.
 */
export function loadArchivedPreferences(
  db: Database.Database,
  options: {
    now?: number;
    limit?: number;
    query?: string;
    pinnedId?: string | null;
  } = {},
) {
  const limit = options.limit ?? ARCHIVE_LIMIT;
  const query = (options.query ?? '').trim().toLowerCase();
  const where = `${USER_ARCHIVED_PREFERENCE_WHERE} AND evidence_count > 0`;
  const pinned = options.pinnedId
    ? (db
        .prepare(
          `SELECT type, label FROM user_preference_memory_archive
           WHERE original_id = ? AND ${where}`,
        )
        .get(options.pinnedId) as GroupKey | undefined)
    : undefined;

  const groups = db
    .prepare(
      `SELECT type, label,
         ${query ? "group_concat(explanation, ' ')" : "''"} AS explanation,
         MAX(polarity = 'positive') AS positive
       FROM user_preference_memory_archive
       WHERE ${where}
       GROUP BY type, label
       ORDER BY MAX(archived_at) DESC, MIN(original_id)`,
    )
    .iterate() as IterableIterator<
    GroupKey & { explanation: string | null; positive: number }
  >;

  let total = 0;
  let matches = 0;
  const selected: [string, string][] = [];
  for (const group of groups) {
    total += 1;
    const isMatch =
      !query ||
      [
        formatPreferenceLabel(group.label, group.type),
        group.label,
        formatPreferenceType(
          group.type,
          group.positive ? 'positive' : 'negative',
        ),
        group.type,
        group.explanation || '',
      ].some((field) => field.toLowerCase().includes(query));
    if (isMatch) matches += 1;
    const isPinned =
      pinned?.type === group.type && pinned.label === group.label;
    if (isPinned || (isMatch && matches <= limit)) {
      selected.push([group.type, group.label]);
    }
  }

  const rows = selected.length
    ? (db
        .prepare(
          `SELECT * FROM user_preference_memory_archive
           WHERE (type, label) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))
             AND ${where}
           ORDER BY archived_at DESC, original_id ASC`,
        )
        .all(JSON.stringify(selected)) as ArchivedPreferenceInputRow[])
    : [];

  const archivedPreferences = resolveArchivedPreferences(rows, {
    now: options.now,
  })
    .map((item) => ({
      id: item.id,
      original_id: item.originalId,
      label: item.label,
      type: item.type,
      polarity: item.polarity,
      strength: item.strength,
      evidence_count: item.evidenceCount,
      opposing_evidence_count: item.opposingEvidenceCount,
      last_reinforced: item.lastReinforced,
      explanation: item.explanation,
      created_at: item.createdAt,
      archive_reason: item.archiveReason,
      archived_at: item.archivedAt,
      displayLabel: formatPreferenceLabel(item.label, item.type),
      displayType: formatPreferenceType(item.type, item.polarity),
    }))
    .sort((a, b) => b.archived_at - a.archived_at || a.id.localeCompare(b.id));

  return { archivedPreferences, total, matches };
}
