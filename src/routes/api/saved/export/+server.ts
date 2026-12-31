import type { RequestHandler } from './$types';
import { listSavedArticlesForExport } from '#lib/server/saved-export.ts';
import {
  parseSavedExportFormat,
  serializeSavedArticlesJson,
  serializeSavedArticlesMarkdown,
  serializeSavedArticlesNetscapeHtml,
} from '#lib/utils/saved-export.ts';

export const GET: RequestHandler = async ({ url, locals }) => {
  if (!locals.sessionId) {
    return Response.json(
      { error: 'Unauthorized' },
      {
        status: 401,
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  }

  const format = parseSavedExportFormat(url.searchParams.get('format'));
  if (!format) {
    return Response.json(
      { error: 'format must be "markdown", "json", or "html"' },
      {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  }

  const articles = listSavedArticlesForExport();

  if (format === 'json') {
    const body = serializeSavedArticlesJson(articles);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="saved-articles.json"',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (format === 'html') {
    const body = serializeSavedArticlesNetscapeHtml(articles);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': 'attachment; filename="saved-articles.html"',
        'Cache-Control': 'no-store',
      },
    });
  }

  const body = serializeSavedArticlesMarkdown(articles);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'attachment; filename="saved-articles.md"',
      'Cache-Control': 'no-store',
    },
  });
};
