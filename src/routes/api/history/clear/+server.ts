import type { RequestHandler } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import { clearHistoryArticles } from '#lib/server/history.ts';

function parseOptionalTimestamp(
  value: unknown,
  field: 'readAfter' | 'readBefore',
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: undefined };
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      return { ok: false, error: `Invalid ${field}` };
    }
    return { ok: true, value };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,13}$/.test(trimmed)) {
      return { ok: false, error: `Invalid ${field}` };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { ok: false, error: `Invalid ${field}` };
    }
    return { ok: true, value: parsed };
  }
  return { ok: false, error: `Invalid ${field}` };
}

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  const rawBody = await request.text();
  if (rawBody.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json(
        { error: 'Request body must be a JSON object' },
        { status: 400 },
      );
    }
    body = parsed as Record<string, unknown>;
  }

  const scope = body.scope;
  if (scope !== 'filtered' && scope !== 'all') {
    return Response.json(
      { error: "Clear scope must be 'filtered' or 'all'" },
      { status: 400 },
    );
  }

  let feedId: string | undefined;
  if (body.feedId !== undefined && body.feedId !== null && body.feedId !== '') {
    if (typeof body.feedId !== 'string') {
      return Response.json({ error: 'Invalid feedId' }, { status: 400 });
    }
    const trimmed = body.feedId.trim();
    if (trimmed.length > 128) {
      return Response.json({ error: 'Invalid feedId' }, { status: 400 });
    }
    if (trimmed.length > 0) {
      feedId = trimmed;
    }
  }

  let category: string | undefined;
  if (
    body.category !== undefined &&
    body.category !== null &&
    body.category !== ''
  ) {
    if (typeof body.category !== 'string') {
      return Response.json({ error: 'Invalid category' }, { status: 400 });
    }
    const normalized = normalizeCategory(body.category);
    if (normalized.length > 128) {
      return Response.json({ error: 'Invalid category' }, { status: 400 });
    }
    if (normalized.length > 0) {
      category = normalized;
    }
  }

  const parsedReadAfter = parseOptionalTimestamp(body.readAfter, 'readAfter');
  if (!parsedReadAfter.ok) {
    return Response.json({ error: parsedReadAfter.error }, { status: 400 });
  }

  const parsedReadBefore = parseOptionalTimestamp(
    body.readBefore,
    'readBefore',
  );
  if (!parsedReadBefore.ok) {
    return Response.json({ error: parsedReadBefore.error }, { status: 400 });
  }

  if (
    parsedReadAfter.value !== undefined &&
    parsedReadBefore.value !== undefined &&
    parsedReadAfter.value > parsedReadBefore.value
  ) {
    return Response.json(
      { error: 'readAfter cannot be greater than readBefore' },
      { status: 400 },
    );
  }

  const hasFilters =
    feedId !== undefined ||
    category !== undefined ||
    parsedReadAfter.value !== undefined ||
    parsedReadBefore.value !== undefined;

  if (scope === 'filtered' && !hasFilters) {
    return Response.json(
      { error: 'Filtered history clear requires at least one active filter' },
      { status: 400 },
    );
  }

  if (scope === 'all' && hasFilters) {
    return Response.json(
      { error: 'All-history clear cannot include filter fields' },
      { status: 400 },
    );
  }

  const result = clearHistoryArticles({
    feedId,
    category,
    readAfter: parsedReadAfter.value,
    readBefore: parsedReadBefore.value,
  });

  return Response.json({
    success: true,
    cleared: result.cleared,
    preservedSaved: result.preservedSaved,
  });
};
