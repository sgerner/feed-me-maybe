import type { RequestHandler } from './$types';
import { hasReadApiAuth } from '#lib/server/auth/tokens.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { isSearchSort, type SearchSort } from '#lib/search-query.ts';
import {
  createSavedSearch,
  deleteSavedSearch,
  listSavedSearches,
  SavedSearchError,
  type SavedSearchField,
  type SavedSearchInput,
  updateSavedSearch,
} from '#lib/server/saved-searches.ts';

function parseSortField(value: unknown): SearchSort | undefined {
  if (value === undefined) return undefined;
  if (isSearchSort(value)) return value;
  throw new SavedSearchError(
    'sort must be recent, oldest, or relevance',
    400,
    'sort',
  );
}

function parseOptionalString(
  value: unknown,
  field: SavedSearchField,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw new SavedSearchError(`${field} must be a string`, 400, field);
}

function parseOptionalBoolean(
  value: unknown,
  field: SavedSearchField,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  throw new SavedSearchError(`${field} must be a boolean`, 400, field);
}

function inputFromBody(body: Record<string, unknown>): SavedSearchInput {
  return {
    name: parseOptionalString(body.name, 'name') ?? '',
    query: parseOptionalString(body.query, 'query') ?? '',
    description: parseOptionalString(body.description, 'description'),
    sort: parseSortField(body.sort),
    pinned: parseOptionalBoolean(body.pinned, 'pinned'),
  };
}

export const GET: RequestHandler = async ({ locals }) => {
  if (!hasReadApiAuth(locals))
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json({ searches: listSavedSearches() });
};

export const HEAD: RequestHandler = async (event) => {
  const response = await GET(event);
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  if (locals.readToken)
    return Response.json(
      { error: 'Read tokens only permit GET and HEAD requests' },
      { status: 403 },
    );
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  try {
    const search = createSavedSearch(inputFromBody(body));
    return Response.json({ search }, { status: 201 });
  } catch (error: unknown) {
    const field = error instanceof SavedSearchError ? error.field : undefined;
    return Response.json(
      {
        error: error instanceof Error ? error.message : 'Invalid saved search',
        ...(field ? { field } : {}),
      },
      { status: error instanceof SavedSearchError ? error.status : 400 },
    );
  }
};

export const PATCH: RequestHandler = async ({ request, locals }) => {
  if (locals.readToken)
    return Response.json(
      { error: 'Read tokens only permit GET and HEAD requests' },
      { status: 403 },
    );
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  try {
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return Response.json({ error: 'id is required' }, { status: 400 });
    }
    const search = updateSavedSearch(body.id, {
      name: parseOptionalString(body.name, 'name'),
      query: parseOptionalString(body.query, 'query'),
      description: parseOptionalString(body.description, 'description'),
      sort: parseSortField(body.sort),
      pinned: parseOptionalBoolean(body.pinned, 'pinned'),
    });
    return Response.json({ search });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Invalid saved search';
    const field = error instanceof SavedSearchError ? error.field : undefined;
    return Response.json(
      {
        error: message,
        ...(field ? { field } : {}),
      },
      { status: error instanceof SavedSearchError ? error.status : 400 },
    );
  }
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
  if (locals.readToken)
    return Response.json(
      { error: 'Read tokens only permit GET and HEAD requests' },
      { status: 403 },
    );
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  try {
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return Response.json({ error: 'id is required' }, { status: 400 });
    }
    return deleteSavedSearch(body.id)
      ? Response.json({ success: true })
      : Response.json({ error: 'Saved search not found' }, { status: 404 });
  } catch (error: unknown) {
    const field = error instanceof SavedSearchError ? error.field : undefined;
    return Response.json(
      {
        error: error instanceof Error ? error.message : 'Invalid request body',
        ...(field ? { field } : {}),
      },
      { status: error instanceof SavedSearchError ? error.status : 400 },
    );
  }
};
