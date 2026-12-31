import type { RequestHandler } from './$types';
import {
  formatSavedImportSizeLimit,
  MAX_SAVED_IMPORT_BYTES,
  MAX_SAVED_IMPORT_REQUEST_BYTES,
} from '#lib/saved-import.ts';
import {
  importSavedArticles,
  SavedImportError,
} from '#lib/server/saved-import.ts';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function tooLargeError(): SavedImportError {
  return new SavedImportError(
    `Import file exceeds the ${formatSavedImportSizeLimit()} upload limit.`,
    413,
  );
}

async function cancelRequestBody(request: Request): Promise<void> {
  try {
    await request.body?.cancel();
  } catch {
    // A disconnect may already have canceled or locked the body stream.
  }
}

async function readBoundedRequestBody(request: Request): Promise<Buffer> {
  if (!request.body) return Buffer.alloc(0);

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (value.byteLength > MAX_SAVED_IMPORT_REQUEST_BYTES - totalBytes) {
        try {
          await reader.cancel();
        } catch {
          // Preserve the 413 response if cancellation races a disconnect.
        }
        throw tooLargeError();
      }

      totalBytes += value.byteLength;
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof SavedImportError) throw error;
    try {
      await reader.cancel(error);
    } catch {
      // Preserve the original stream read error.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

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
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_SAVED_IMPORT_REQUEST_BYTES
    ) {
      await cancelRequestBody(request);
      throw tooLargeError();
    }
  }

  const body = await readBoundedRequestBody(request);
  const boundedRequest = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: body.byteLength > 0 ? new Uint8Array(body) : null,
  });
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    let formData: FormData;
    try {
      formData = await boundedRequest.formData();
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
      throw tooLargeError();
    }
    return {
      content: await fileEntry.text(),
      filename: fileEntry.name || undefined,
    };
  }

  if (contentType.includes('application/json')) {
    let parsed: unknown;
    try {
      parsed = await boundedRequest.json();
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

  const rawText = await boundedRequest.text();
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
