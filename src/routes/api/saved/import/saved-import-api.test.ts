import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  MAX_SAVED_IMPORT_BYTES,
  MAX_SAVED_IMPORT_REQUEST_BYTES,
} from '#lib/saved-import.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { serializeSavedArticlesJson } from '#lib/utils/saved-export.ts';

vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));

import { POST } from './+server.ts';

describe('Saved articles import API (/api/saved/import)', () => {
  let handle: TestDbHandle;

  beforeAll(() => {
    handle = createTestDb('feed-saved-import-api-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
  });

  it('rejects unauthenticated requests with 401 and Cache-Control: no-store', async () => {
    const req = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'url\nhttps://example.com/a\n' }),
    });

    const res = await POST({
      request: req,
      locals: { sessionId: null },
    } as never);

    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('accepts multipart/form-data file uploads and imports links', async () => {
    const formData = new FormData();
    const csvContent =
      'url,title,tags\nhttps://example.com/multipart,"Multipart Link","reading, web"\n';
    formData.append(
      'file',
      new File([csvContent], 'reading-list.csv', { type: 'text/csv' }),
    );

    const req = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      body: formData,
    });

    const res = await POST({
      request: req,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      format: string;
      imported: number;
      alreadySaved: number;
      skipped: number;
      queuedCrawls: number;
    };
    expect(body).toMatchObject({
      format: 'csv',
      imported: 1,
      alreadySaved: 0,
      skipped: 0,
      queuedCrawls: 1,
    });
  });

  it('accepts Feed Me Maybe Saved JSON payloads directly', async () => {
    const jsonBody = serializeSavedArticlesJson([
      {
        id: 'exp-1',
        title: 'Backup Link',
        url: 'https://example.com/backup',
        feedTitle: 'Saved Pages',
        author: '',
        publishedAt: null,
        savedAt: '2026-03-01T00:00:00.000Z',
        read: false,
        tags: ['backup'],
        note: 'Restored note',
        highlights: [],
      },
    ]);

    const req = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: jsonBody,
    });

    const res = await POST({
      request: req,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { format: string; imported: number };
    expect(body.format).toBe('saved_json');
    expect(body.imported).toBe(1);
  });

  it('returns 400 when CSV lacks a url/link column and 413 when payload exceeds size limit', async () => {
    const badReq = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'name,notes\nFoo,Bar\n',
        filename: 'invalid.csv',
      }),
    });

    const badRes = await POST({
      request: badReq,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(badRes.status).toBe(400);
    expect(badRes.headers.get('cache-control')).toBe('no-store');

    const oversizedReq = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_SAVED_IMPORT_BYTES + 1024 * 1024),
      },
      body: JSON.stringify({ content: 'url\nhttps://example.com/1\n' }),
    });

    const oversizedRes = await POST({
      request: oversizedReq,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get('cache-control')).toBe('no-store');
  });

  it('cancels a declared oversized body before reading or parsing it', async () => {
    let bodyPulled = false;
    let bodyCanceled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          bodyPulled = true;
        },
        cancel() {
          bodyCanceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const req = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_SAVED_IMPORT_REQUEST_BYTES + 1),
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const res = await POST({
      request: req,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(413);
    expect(bodyPulled).toBe(false);
    expect(bodyCanceled).toBe(true);
  });

  it('cancels a chunked body as soon as its actual bytes exceed the request cap', async () => {
    let bodyCanceled = false;
    let sentOversizedChunk = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sentOversizedChunk) return;
          sentOversizedChunk = true;
          controller.enqueue(
            new Uint8Array(MAX_SAVED_IMPORT_REQUEST_BYTES + 1),
          );
        },
        cancel() {
          bodyCanceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const req = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body,
      duplex: 'half',
    } as RequestInit);

    const res = await POST({
      request: req,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(413);
    expect(bodyCanceled).toBe(true);
  });

  it('rejects a file above the advertised cap while it still fits under the adapter request cap', async () => {
    const formData = new FormData();
    formData.append(
      'file',
      new File([new Uint8Array(MAX_SAVED_IMPORT_BYTES + 1)], 'too-large.csv', {
        type: 'text/csv',
      }),
    );
    const req = new Request('http://localhost/api/saved/import', {
      method: 'POST',
      body: formData,
    });

    const res = await POST({
      request: req,
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(413);
  });
});
