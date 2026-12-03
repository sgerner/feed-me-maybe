import crypto from 'node:crypto';
import { isReadOnlySearchQuery } from '#lib/search-query.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  countSearchMatchesBatch,
  parseSearchQuery,
  resolveSearchSort,
  SearchQueryError,
  type ParsedSearchQuery,
  type SearchMatchCounts,
  type SearchSort,
} from './search';

export type SavedSearch = {
  id: string;
  name: string;
  query: string;
  description: string;
  sort: SearchSort;
  pinned: boolean;
  unreadCount: number;
  totalCount: number;
  createdAt: number;
  updatedAt: number;
};

export type SavedSearchInput = {
  name: string;
  query?: string;
  description?: string;
  sort?: SearchSort;
  pinned?: boolean;
};

export type SavedSearchField =
  'name' | 'query' | 'description' | 'sort' | 'pinned';

export class SavedSearchError extends Error {
  status: number;
  field?: SavedSearchField;

  constructor(message: string, status = 400, field?: SavedSearchField) {
    super(message);
    this.name = 'SavedSearchError';
    this.status = status;
    this.field = field;
  }
}

type SavedSearchRow = {
  id: string;
  name: string;
  query: string;
  description: string | null;
  sort: string | null;
  pinned: number;
  created_at: number;
  updated_at: number;
};

const ZERO_COUNTS: SearchMatchCounts = { unreadCount: 0, totalCount: 0 };

function parseSavedRowQuery(
  query: string,
  rawSort: string | null,
): { parsed: ParsedSearchQuery | null; sort: SearchSort } {
  const candidate: SearchSort | undefined =
    rawSort === 'recent' || rawSort === 'relevance' ? rawSort : undefined;
  if (!query.trim()) {
    return { parsed: null, sort: 'recent' };
  }
  try {
    const parsed = parseSearchQuery(query);
    return {
      parsed,
      sort: resolveSearchSort(parsed, candidate),
    };
  } catch {
    return {
      parsed: null,
      sort: 'recent',
    };
  }
}

function toSavedSearch(
  row: SavedSearchRow,
  sort: SearchSort,
  counts: SearchMatchCounts,
): SavedSearch {
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    description: row.description || '',
    sort,
    pinned: Boolean(row.pinned),
    unreadCount: counts.unreadCount,
    totalCount: counts.totalCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSavedSearchesBatch(
  rows: SavedSearchRow[],
  options: { includeTotal: boolean },
): SavedSearch[] {
  if (rows.length === 0) return [];

  const evaluated = rows.map((row) => parseSavedRowQuery(row.query, row.sort));
  const validQueries: ParsedSearchQuery[] = [];
  const validRowIndices: number[] = [];

  for (let index = 0; index < evaluated.length; index += 1) {
    const parsed = evaluated[index]?.parsed;
    if (parsed) {
      validQueries.push(parsed);
      validRowIndices.push(index);
    }
  }

  const countsByRow = new Array<SearchMatchCounts>(rows.length).fill(
    ZERO_COUNTS,
  );
  if (validQueries.length > 0) {
    try {
      const batchCounts = countSearchMatchesBatch(validQueries, options);
      for (let i = 0; i < validRowIndices.length; i += 1) {
        countsByRow[validRowIndices[i]] = batchCounts[i] ?? ZERO_COUNTS;
      }
    } catch {
      // Fall back safely if an unexpected FTS5 runtime error occurs.
    }
  }

  return rows.map((row, index) =>
    toSavedSearch(row, evaluated[index].sort, countsByRow[index]),
  );
}

function mapSingleSavedSearchWithParsed(
  row: SavedSearchRow,
  parsed: ParsedSearchQuery | null,
  sort: SearchSort,
): SavedSearch {
  if (!parsed) {
    return toSavedSearch(row, sort, ZERO_COUNTS);
  }
  let counts: SearchMatchCounts;
  try {
    counts =
      countSearchMatchesBatch([parsed], { includeTotal: true })[0] ??
      ZERO_COUNTS;
  } catch {
    counts = ZERO_COUNTS;
  }
  return toSavedSearch(row, sort, counts);
}

function normalizeName(name: string): string {
  const normalized = name.trim();
  if (!normalized || normalized.length > 120) {
    throw new SavedSearchError(
      'name must be between 1 and 120 characters',
      400,
      'name',
    );
  }
  return normalized;
}

function normalizeQuery(query: string): {
  query: string;
  parsed: ParsedSearchQuery;
} {
  if (query.length > 2000) {
    throw new SavedSearchError(
      'query must be at most 2000 characters',
      400,
      'query',
    );
  }
  const trimmed = query.trim();
  if (!trimmed) {
    throw new SavedSearchError(
      'Enter a search word or supported filter.',
      400,
      'query',
    );
  }
  try {
    const parsed = parseSearchQuery(trimmed);
    return { query: trimmed, parsed };
  } catch (caught) {
    if (caught instanceof SearchQueryError) {
      throw new SavedSearchError(caught.message, 400, 'query');
    }
    throw caught;
  }
}

function normalizeDescription(description: string | undefined): string {
  const normalized = description?.trim() || '';
  if (normalized.length > 500) {
    throw new SavedSearchError(
      'description must be at most 500 characters',
      400,
      'description',
    );
  }
  return normalized;
}

function normalizeSort(
  parsed: ParsedSearchQuery,
  sort: unknown,
  fallback?: SearchSort,
): SearchSort {
  if (sort !== undefined && sort !== 'recent' && sort !== 'relevance') {
    throw new SavedSearchError('sort must be recent or relevance', 400, 'sort');
  }
  const requested = (sort as SearchSort | undefined) ?? fallback;
  try {
    return resolveSearchSort(parsed, requested);
  } catch (caught) {
    if (caught instanceof SearchQueryError) {
      throw new SavedSearchError(caught.message, 400, 'sort');
    }
    throw caught;
  }
}

const SAVED_SEARCH_COLUMNS =
  'id, name, query, description, sort, pinned, created_at, updated_at';

export function listSavedSearches(): SavedSearch[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT ${SAVED_SEARCH_COLUMNS}
       FROM saved_searches
       ORDER BY pinned DESC, lower(name) ASC, updated_at DESC`,
    )
    .all() as SavedSearchRow[];
  return mapSavedSearchesBatch(rows, { includeTotal: true });
}

export function listPinnedSavedSearches(): SavedSearch[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT ${SAVED_SEARCH_COLUMNS}
       FROM saved_searches
       WHERE pinned = 1
       ORDER BY lower(name) ASC, updated_at DESC`,
    )
    .all() as SavedSearchRow[];
  const needsTotal = rows.some((row) => isReadOnlySearchQuery(row.query));
  const mapped = mapSavedSearchesBatch(rows, { includeTotal: needsTotal });
  if (!needsTotal) return mapped;
  return mapped.map((entry) =>
    isReadOnlySearchQuery(entry.query) ? entry : { ...entry, totalCount: 0 },
  );
}

export function createSavedSearch(input: SavedSearchInput): SavedSearch {
  const name = normalizeName(input.name);
  const { query, parsed } = normalizeQuery(input.query || '');
  const description = normalizeDescription(input.description);
  const sort = normalizeSort(parsed, input.sort);
  const now = Date.now();
  const id = crypto.randomUUID();
  const pinnedFlag = input.pinned ? 1 : 0;
  const db = getDb();
  db.prepare(
    `INSERT INTO saved_searches
      (id, name, query, description, sort, pinned, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, name, query, description, sort, pinnedFlag, now, now);
  const createdRow = db
    .prepare(`SELECT ${SAVED_SEARCH_COLUMNS} FROM saved_searches WHERE id = ?`)
    .get(id) as SavedSearchRow;
  return mapSingleSavedSearchWithParsed(createdRow, parsed, sort);
}

function tryParseStoredQuery(query: string): ParsedSearchQuery | null {
  if (!query.trim()) return null;
  try {
    return parseSearchQuery(query);
  } catch (caught) {
    if (caught instanceof SearchQueryError) {
      return null;
    }
    throw caught;
  }
}

export function updateSavedSearch(
  id: string,
  input: {
    name?: string;
    query?: string;
    description?: string;
    sort?: SearchSort;
    pinned?: boolean;
  },
): SavedSearch {
  if (!id.trim()) throw new SavedSearchError('id is required');
  const db = getDb();
  const existing = db
    .prepare(`SELECT ${SAVED_SEARCH_COLUMNS} FROM saved_searches WHERE id = ?`)
    .get(id) as SavedSearchRow | undefined;
  if (!existing) throw new SavedSearchError('Saved search not found', 404);

  const name =
    input.name === undefined ? existing.name : normalizeName(input.name);
  const queryState =
    input.query === undefined
      ? { query: existing.query, parsed: tryParseStoredQuery(existing.query) }
      : normalizeQuery(input.query);
  const description =
    input.description === undefined
      ? existing.description || ''
      : normalizeDescription(input.description);

  if (
    input.sort !== undefined &&
    input.sort !== 'recent' &&
    input.sort !== 'relevance'
  ) {
    throw new SavedSearchError('sort must be recent or relevance', 400, 'sort');
  }
  const existingSort: SearchSort =
    existing.sort === 'recent' ? 'recent' : 'relevance';
  const sort: SearchSort = queryState.parsed
    ? normalizeSort(queryState.parsed, input.sort, existingSort)
    : 'recent';
  const pinned =
    input.pinned === undefined ? Boolean(existing.pinned) : input.pinned;
  const updatedAt = Date.now();
  db.prepare(
    `UPDATE saved_searches
     SET name = ?, query = ?, description = ?, sort = ?, pinned = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    name,
    queryState.query,
    description,
    sort,
    pinned ? 1 : 0,
    updatedAt,
    id,
  );
  const updatedRow = db
    .prepare(`SELECT ${SAVED_SEARCH_COLUMNS} FROM saved_searches WHERE id = ?`)
    .get(id) as SavedSearchRow;
  return mapSingleSavedSearchWithParsed(updatedRow, queryState.parsed, sort);
}

export function deleteSavedSearch(id: string): boolean {
  const result = getDb()
    .prepare('DELETE FROM saved_searches WHERE id = ?')
    .run(id);
  return result.changes > 0;
}
