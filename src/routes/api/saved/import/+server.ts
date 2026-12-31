import type { RequestHandler } from './$types';
import { MAX_SAVED_IMPORT_BYTES } from '#lib/saved-import.ts';
import {
  importSavedArticles,
  SavedImportError,
} from '#lib/server/saved-import.ts';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

async function extractImportPayload(
  request: Request,
): Promise<{ content: string; filename?: string }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    // Allow modest multipart framing overhead above the file size limit.
    const maxTransferBytes = MAX_SAVED_IMPORT_BYTES + 256 * 1024;
    if (Number.isFinite(declaredLength) && declaredLength > maxTransferBytes) {
      throw new SavedImportError(
        `Import file exceeds the ${Math.floor(MAX_SAVED_IMPORT_BYTES / (1024 * 1024))} MB upload limit.`,
        413,
      );
    }
  }

  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      throw new SavedImportError('Invalid multipart upload payload.', 400);
    }
    const fileEntry = formData.get('file');
    if (typeof fileEntry === 'string') {
      return { content: fileEntry };
    }
    if (!fileEntry || typeof fileEntry.text !== 'function') {
      throw new SavedImportError('Import file is required.', 400);
    }
    if (fileEntry.size > MAX_SAVED_IMPORT_BYTES) {
      throw new SavedImportError(
        `Import file exceeds the ${Math.floor(MAX_SAVED_IMPORT_BYTES / (1024 * 1024))} MB upload limit.`,
        413,
      );
    }
    return {
      content: await fileEntry.text(),
      filename: fileEntry.name || undefined,
    };
  }

  if (contentType.includes('application/json')) {
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch {
      throw new SavedImportError('Invalid JSON request body.', 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SavedImportError('Invalid request body.', 400);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.content === 'string') {
      return {
        content: record.content,
        filename:
          typeof record.filename === 'string' ? record.filename : undefined,
      };
    }
    if ('schemaVersion' in record && Array.isArray(record.articles)) {
      return {
        content: JSON.stringify(record),
        filename: 'saved-articles.json',
      };
    }
    throw new SavedImportError(
      'Request body must include a file or content string.',
      400,
    );
  }

  const rawText = await request.text();
  if (!rawText.trim()) {
    throw new SavedImportError('Import file is required.', 400);
  }
  return { content: rawText };
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  try {
    const { content, filename } = await extractImportPayload(request);
    const result = importSavedArticles(content, { filename });
    return jsonResponse(result, 200);
  } catch (error) {
    if (error instanceof SavedImportError) {
      return jsonResponse({ error: error.message }, error.status);
    }
    throw error;
  }
};
