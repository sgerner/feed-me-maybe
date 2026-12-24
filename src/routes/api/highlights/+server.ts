import type { RequestHandler } from './$types';
import {
  DEFAULT_HIGHLIGHTS_PAGE_LIMIT,
  HighlightError,
  listAllHighlights,
  MAX_HIGHLIGHTS_PAGE_LIMIT,
} from '#lib/server/highlights.ts';
import { formatCrossArticleHighlightsMarkdown } from '#lib/utils/article-markdown.ts';

export const GET: RequestHandler = async ({ url, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawFormat = (url.searchParams.get('format') ?? 'json')
    .trim()
    .toLowerCase();
  if (rawFormat !== 'json' && rawFormat !== 'markdown') {
    return Response.json(
      { error: 'format must be "json" or "markdown"' },
      { status: 400 },
    );
  }

  const q = url.searchParams.get('q') ?? undefined;
  const feedId = url.searchParams.get('feedId') ?? undefined;
  const tag = url.searchParams.get('tag') ?? undefined;
  const cursor = url.searchParams.get('cursor') ?? undefined;

  const rawLimit = url.searchParams.get('limit');
  let limit: number | null =
    rawFormat === 'markdown' ? null : DEFAULT_HIGHLIGHTS_PAGE_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const parsed = Number.parseInt(rawLimit, 10);
    if (
      !Number.isFinite(parsed) ||
      parsed <= 0 ||
      String(parsed) !== rawLimit.trim()
    ) {
      return Response.json(
        { error: 'limit must be a positive integer' },
        { status: 400 },
      );
    }
    limit = Math.min(parsed, MAX_HIGHLIGHTS_PAGE_LIMIT);
  }

  try {
    const result = listAllHighlights({
      q,
      feedId,
      tag,
      cursor,
      limit,
    });

    if (rawFormat === 'markdown') {
      const markdown = formatCrossArticleHighlightsMarkdown(result.highlights);
      return new Response(markdown, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="highlights.md"',
          'Cache-Control': 'no-store',
        },
      });
    }

    return Response.json(result, {
      headers: {
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof HighlightError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      { error: 'Failed to load highlights' },
      { status: 500 },
    );
  }
};
