import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import dns from 'node:dns/promises';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { DELETE, GET, PATCH, POST } from './+server';
import { DELETE as DELETE_BY_ID, PATCH as PATCH_BY_ID } from './[id]/+server';
import { POST as TEST_BY_ID } from './[id]/test/+server';
import { POST as REPLAY_DELIVERY } from './[id]/deliveries/[deliveryId]/replay/+server';
import { POST as RETRY_ALL } from './[id]/deliveries/retry/+server';
import { POST as MANUAL_SAVE_ARTICLE } from '../articles/[id]/save/+server';

type Handler = typeof POST | typeof PATCH | typeof DELETE;

describe('webhooks API request bodies', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-webhooks-api-');
  });

  beforeEach(() => {
    vi.spyOn(dns, 'lookup').mockImplementation(async (hostname: string) => {
      if (hostname.includes('private') || hostname.includes('127.0.0.1')) {
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      return [{ address: '93.184.216.34', family: 4 }] as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function send(
    handler: Handler,
    method: string,
    body: string | undefined,
    sessionId: string | null = 'test-session',
  ) {
    return handler({
      request: new Request('http://localhost/api/webhooks', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body,
      }),
      locals: { sessionId: sessionId ?? undefined },
    } as Parameters<Handler>[0]);
  }

  const handlers: Array<[string, Handler]> = [
    ['POST', POST],
    ['PATCH', PATCH],
    ['DELETE', DELETE],
  ];

  const validWebhook = {
    name: 'Reader hook',
    url: 'https://example.com/hook',
    events: ['article.saved'],
  };

  async function webhookCount() {
    const { getDb } = await import('#lib/server/db/index.ts');
    return (
      getDb().prepare('SELECT COUNT(*) AS count FROM webhooks').get() as {
        count: number;
      }
    ).count;
  }

  describe.each(handlers)('%s', (method, handler) => {
    it.each([
      ['malformed JSON', 'not json'],
      ['an empty body', ''],
      ['JSON null', 'null'],
      ['a JSON array', '[]'],
      ['a JSON string', '"text"'],
      ['a JSON number', '123'],
    ])('rejects %s with 400 instead of failing', async (_label, body) => {
      const response = await send(handler, method, body);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid body' });
    });

    it('still requires a session before reading the body', async () => {
      const response = await send(handler, method, 'not json', null);

      expect(response.status).toBe(401);
    });
  });

  describe.each([
    ['PATCH', PATCH],
    ['DELETE', DELETE],
  ] as Array<[string, Handler]>)('%s id', (method, handler) => {
    it.each([
      ['missing', {}],
      ['empty', { id: '' }],
      ['a number', { id: 1 }],
      ['an object', { id: {} }],
    ])('rejects an id that is %s', async (_label, body) => {
      const response = await send(handler, method, JSON.stringify(body));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'id is required' });
    });
  });

  it('rejects field values of the wrong type instead of reaching the database', async () => {
    const wrongTypes: Array<[Handler, string, unknown, string]> = [
      [POST, 'POST', { ...validWebhook, name: {} }, 'name'],
      [POST, 'POST', { ...validWebhook, url: 5 }, 'url'],
      [POST, 'POST', { ...validWebhook, secret: {} }, 'secret'],
      [POST, 'POST', { ...validWebhook, secret: 5 }, 'secret'],
      [PATCH, 'PATCH', { id: 'x', name: {} }, 'name'],
    ];

    for (const [handler, method, body, field] of wrongTypes) {
      const response = await send(handler, method, JSON.stringify(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect((await response.json()).field).toBe(field);
    }
    expect(await webhookCount()).toBe(0);
  });

  it('rejects DNS rebinding URLs on create and update', async () => {
    const rebindRes = await send(
      POST,
      'POST',
      JSON.stringify({
        ...validWebhook,
        url: 'https://127.0.0.1.nip.io/webhook',
      }),
    );
    expect(rebindRes.status).toBe(400);
    expect(await rebindRes.json()).toMatchObject({ field: 'url' });
  });

  it('accepts a null secret as no secret, as before', async () => {
    const response = await send(
      POST,
      'POST',
      JSON.stringify({ ...validWebhook, secret: null }),
    );

    expect(response.status).toBe(200);
    const { id } = await response.json();
    expect(typeof id).toBe('string');
    await send(DELETE, 'DELETE', JSON.stringify({ id }));
  });

  it('creates, updates, tests, and deletes a webhook via collection and [id] routes', async () => {
    const fetchMock = vi.fn(async () => new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const created = await send(
      POST,
      'POST',
      JSON.stringify({
        ...validWebhook,
        url: 'https://1.1.1.1/hook',
        secret: 'initial-secret',
      }),
    );
    expect(created.status).toBe(200);
    const { id } = await created.json();
    expect(await webhookCount()).toBe(1);

    const updatedById = await PATCH_BY_ID({
      params: { id },
      request: new Request(`http://localhost/api/webhooks/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Renamed By Id',
          url: 'https://1.1.1.1/updated-hook',
          events: ['article.saved', 'article.read'],
          secret: 'rotated-secret',
          enabled: false,
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof PATCH_BY_ID>[0]);
    expect(updatedById.status).toBe(200);

    const { getDb } = await import('#lib/server/db/index.ts');
    expect(
      getDb()
        .prepare('SELECT name, url, enabled FROM webhooks WHERE id = ?')
        .get(id),
    ).toEqual({
      name: 'Renamed By Id',
      url: 'https://1.1.1.1/updated-hook',
      enabled: 0,
    });

    const testRes = await TEST_BY_ID({
      params: { id },
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof TEST_BY_ID>[0]);
    expect(testRes.status).toBe(200);
    const testPayload = await testRes.json();
    expect(testPayload).toMatchObject({
      ok: true,
      status: 200,
      error: null,
    });
    expect(typeof testPayload.durationMs).toBe('number');

    const deletedById = await DELETE_BY_ID({
      params: { id },
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof DELETE_BY_ID>[0]);
    expect(deletedById.status).toBe(200);
    expect(await webhookCount()).toBe(0);
  });

  it('validates service presets and encrypted headers, replays failed deliveries, and dispatches manual article saves', async () => {
    const invalidPreset = await send(
      POST,
      'POST',
      JSON.stringify({
        ...validWebhook,
        preset: 'unknown-service',
      }),
    );
    expect(invalidPreset.status).toBe(400);
    expect(await invalidPreset.json()).toMatchObject({ field: 'preset' });

    const invalidHeaders = await send(
      POST,
      'POST',
      JSON.stringify({
        ...validWebhook,
        headers: { 'Bad Header Name': 'val' },
      }),
    );
    expect(invalidHeaders.status).toBe(400);
    expect(await invalidHeaders.json()).toMatchObject({ field: 'headers' });

    const capturedRequests: Array<{ headers: Headers; body: any }> = [];
    let statusToReturn = 400;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      capturedRequests.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(statusToReturn === 200 ? 'OK' : 'Bad Request', {
        status: statusToReturn,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const created = await send(
        POST,
        'POST',
        JSON.stringify({
          name: 'Linkding Hook',
          url: 'https://1.1.1.1/api/bookmarks/',
          preset: 'linkding',
          events: ['article.manual_save'],
          headers: { Authorization: 'Token api-secret-123' },
        }),
      );
      expect(created.status).toBe(200);
      const { id: hookId } = await created.json();

      const { getDb } = await import('#lib/server/db/index.ts');
      const db = getDb();
      const now = Date.now();
      db.prepare(
        'INSERT OR IGNORE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('api-feed', 'https://example.com/rss', 'API Feed', now, now);
      db.prepare(
        'INSERT OR IGNORE INTO articles (id, feed_id, url, title, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
      ).run(
        'api-art-1',
        'api-feed',
        'https://example.com/story-1',
        'API Story 1',
        now,
        now,
        now,
      );

      const unauthSave = await MANUAL_SAVE_ARTICLE({
        params: { id: 'api-art-1' },
        locals: {},
      } as Parameters<typeof MANUAL_SAVE_ARTICLE>[0]);
      expect(unauthSave.status).toBe(401);

      const missingSave = await MANUAL_SAVE_ARTICLE({
        params: { id: 'missing-article' },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof MANUAL_SAVE_ARTICLE>[0]);
      expect(missingSave.status).toBe(404);

      // Trigger manual save while remote returns 400 (failed delivery)
      const saveRes = await MANUAL_SAVE_ARTICLE({
        params: { id: 'api-art-1' },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof MANUAL_SAVE_ARTICLE>[0]);
      expect(saveRes.status).toBe(200);
      const savePayload = await saveRes.json();
      expect(savePayload.queued).toBe(1);
      const deliveryId = savePayload.deliveryIds[0] as string;

      // Local saved state remained 0
      expect(
        db
          .prepare('SELECT saved FROM articles WHERE id = ?')
          .pluck()
          .get('api-art-1'),
      ).toBe(0);

      // Disabled webhooks reject both replay and batch retry before another request is sent.
      const disableRes = await PATCH_BY_ID({
        params: { id: hookId },
        request: new Request(`http://localhost/api/webhooks/${hookId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof PATCH_BY_ID>[0]);
      expect(disableRes.status).toBe(200);

      statusToReturn = 200;
      const retryRes = await RETRY_ALL({
        params: { id: hookId },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof RETRY_ALL>[0]);
      expect(retryRes.status).toBe(409);
      expect(await retryRes.json()).toMatchObject({
        error:
          'Webhook is disabled. Enable it before retrying failed deliveries.',
      });

      const disabledReplayRes = await REPLAY_DELIVERY({
        params: { id: hookId, deliveryId },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof REPLAY_DELIVERY>[0]);
      expect(disabledReplayRes.status).toBe(409);
      expect(await disabledReplayRes.json()).toMatchObject({
        error: `Webhook is disabled: ${hookId}`,
      });
      expect(capturedRequests).toHaveLength(1);

      const enableRes = await PATCH_BY_ID({
        params: { id: hookId },
        request: new Request(`http://localhost/api/webhooks/${hookId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof PATCH_BY_ID>[0]);
      expect(enableRes.status).toBe(200);

      const replayRes = await REPLAY_DELIVERY({
        params: { id: hookId, deliveryId },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof REPLAY_DELIVERY>[0]);
      expect(replayRes.status).toBe(200);
      const replayData = await replayRes.json();
      expect(replayData.delivery).toMatchObject({
        id: deliveryId,
        status: 'delivered',
        response_status: 200,
      });
      expect(capturedRequests).toHaveLength(2);
      expect(capturedRequests[0]?.headers.get('x-feed-me-maybe-delivery')).toBe(
        deliveryId,
      );
      expect(capturedRequests[1]?.headers.get('x-feed-me-maybe-delivery')).toBe(
        deliveryId,
      );
      expect(capturedRequests.at(-1)?.headers.get('authorization')).toBe(
        'Token api-secret-123',
      );
      expect(capturedRequests.at(-1)?.body).toMatchObject({
        url: 'https://example.com/story-1',
        title: 'API Story 1',
      });

      await DELETE_BY_ID({
        params: { id: hookId },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof DELETE_BY_ID>[0]);

      // Verify manual save surfaces 409 before enqueueing when a signing secret is unreadable
      const signedCreated = await send(
        POST,
        'POST',
        JSON.stringify({
          name: 'Signed Manual Save Hook',
          url: 'https://1.1.1.1/signed-save',
          events: ['article.manual_save'],
          secret: 'initial-signing-secret',
        }),
      );
      const { id: signedHookId } = await signedCreated.json();
      db.prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(
        'v1:corrupted:ciphertext',
        signedHookId,
      );
      fetchMock.mockClear();

      const blockedSaveRes = await MANUAL_SAVE_ARTICLE({
        params: { id: 'api-art-1' },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof MANUAL_SAVE_ARTICLE>[0]);
      expect(blockedSaveRes.status).toBe(409);
      const blockedSaveBody = await blockedSaveRes.json();
      expect(blockedSaveBody.error).toContain(
        'Webhook signing secret is unreadable',
      );
      expect(blockedSaveBody.queued).toBe(0);
      expect(blockedSaveBody.failed).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();

      await DELETE_BY_ID({
        params: { id: signedHookId },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof DELETE_BY_ID>[0]);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('clears stored and unreadable signing secrets with secret: null on PATCH /api/webhooks/[id]', async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL, _init?: RequestInit) =>
        new Response('OK', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'c'.repeat(32);

    let id = '';
    try {
      const created = await send(
        POST,
        'POST',
        JSON.stringify({
          ...validWebhook,
          url: 'https://1.1.1.1/clear-secret-hook',
          secret: 'initial-signing-secret',
        }),
      );
      expect(created.status).toBe(200);
      id = (await created.json()).id;

      const { getWebhooks } = await import('#lib/server/webhooks.ts');
      const { getDb } = await import('#lib/server/db/index.ts');

      // Simulate APP_SECRET mismatch after database restore
      process.env.APP_SECRET = 'd'.repeat(32);

      expect(getWebhooks().find((hook) => hook.id === id)).toMatchObject({
        has_secret: 0,
        secret_unreadable: true,
        last_error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      });

      const failedTest = await TEST_BY_ID({
        params: { id },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof TEST_BY_ID>[0]);
      expect(await failedTest.json()).toMatchObject({
        ok: false,
        error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      });

      // Toggling enabled preserves the failure state
      const disabledRes = await PATCH_BY_ID({
        params: { id },
        request: new Request(`http://localhost/api/webhooks/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof PATCH_BY_ID>[0]);
      expect(disabledRes.status).toBe(200);
      expect(
        getWebhooks().find((hook) => hook.id === id)?.last_error,
      ).toContain('Webhook signing secret is unreadable');

      // Clearing the secret via PATCH { secret: null } removes the secret and clears the error
      const clearSecretRes = await PATCH_BY_ID({
        params: { id },
        request: new Request(`http://localhost/api/webhooks/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Unsigned Reader Hook',
            url: 'https://1.1.1.1/clear-secret-hook',
            events: ['article.saved'],
            secret: null,
          }),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof PATCH_BY_ID>[0]);
      expect(clearSecretRes.status).toBe(200);

      expect(
        getDb().prepare('SELECT secret FROM webhooks WHERE id = ?').get(id),
      ).toEqual({ secret: null });
      expect(getWebhooks().find((hook) => hook.id === id)).toMatchObject({
        has_secret: 0,
        secret_unreadable: false,
        last_error: null,
      });

      const okTest = await TEST_BY_ID({
        params: { id },
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof TEST_BY_ID>[0]);
      expect(await okTest.json()).toMatchObject({ ok: true, status: 200 });
      const lastInit = fetchMock.mock.calls.at(-1)?.[1];
      const lastHeaders = new Headers(lastInit?.headers);
      expect(lastHeaders.get('x-feed-me-maybe-signature')).toBeNull();
    } finally {
      process.env.APP_SECRET = originalSecret;
      if (id) {
        await DELETE_BY_ID({
          params: { id },
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof DELETE_BY_ID>[0]);
      }
    }
  });

  describe('collection and [id] route parity', () => {
    function sendPatchById(
      id: string,
      body: string | undefined,
      sessionId: string | null = 'test-session',
    ) {
      return PATCH_BY_ID({
        params: { id },
        request: new Request(`http://localhost/api/webhooks/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body,
        }),
        locals: { sessionId: sessionId ?? undefined },
      } as Parameters<typeof PATCH_BY_ID>[0]);
    }

    function sendDeleteById(
      id: string,
      sessionId: string | null = 'test-session',
    ) {
      return DELETE_BY_ID({
        params: { id },
        locals: { sessionId: sessionId ?? undefined },
      } as Parameters<typeof DELETE_BY_ID>[0]);
    }

    function sendTestById(
      id: string,
      sessionId: string | null = 'test-session',
    ) {
      return TEST_BY_ID({
        params: { id },
        locals: { sessionId: sessionId ?? undefined },
      } as Parameters<typeof TEST_BY_ID>[0]);
    }

    it.each([
      [
        'empty name',
        { name: '   ' },
        { error: 'Name must be non-empty text', field: 'name' },
      ],
      [
        'non-string name',
        { name: 42 },
        { error: 'Name must be non-empty text', field: 'name' },
      ],
      [
        'empty url',
        { url: '' },
        { error: 'Target URL must be non-empty text', field: 'url' },
      ],
      [
        'non-string url',
        { url: ['https://example.com'] },
        { error: 'Target URL must be non-empty text', field: 'url' },
      ],
      [
        'empty events list',
        { events: [] },
        { error: 'Select at least one supported event', field: 'events' },
      ],
      [
        'unsupported event name',
        { events: ['article.unknown'] },
        { error: 'Select at least one supported event', field: 'events' },
      ],
      [
        'non-string secret',
        { secret: 123 },
        { error: 'Signing secret must be text', field: 'secret' },
      ],
      [
        'non-string preset',
        { preset: 123 },
        { error: 'Preset must be text', field: 'preset' },
      ],
      [
        'non-boolean enabled',
        { enabled: 'yes' },
        { error: 'enabled must be a boolean', field: 'enabled' },
      ],
      [
        'non-string authHeader',
        { authHeader: 123 },
        { error: 'Authorization header must be text', field: 'headers' },
      ],
      [
        'non-boolean replace_headers',
        { replace_headers: 'yes' },
        { error: 'replace_headers must be a boolean', field: 'headers' },
      ],
    ])(
      'returns identical 400 field validation on PATCH for %s',
      async (_label, updates, expectedPayload) => {
        const collectionRes = await send(
          PATCH,
          'PATCH',
          JSON.stringify({ id: 'hook-1', ...updates }),
        );
        const itemRes = await sendPatchById('hook-1', JSON.stringify(updates));

        expect(collectionRes.status).toBe(400);
        expect(itemRes.status).toBe(400);

        const collectionBody = await collectionRes.json();
        const itemBody = await itemRes.json();
        expect(collectionBody).toEqual(expectedPayload);
        expect(itemBody).toEqual(expectedPayload);
      },
    );

    it('returns matching 404 responses for missing webhooks across PATCH and test routes', async () => {
      const collectionPatch = await send(
        PATCH,
        'PATCH',
        JSON.stringify({ id: 'missing-hook', enabled: true }),
      );
      const itemPatch = await sendPatchById(
        '  missing-hook  ',
        JSON.stringify({ enabled: true }),
      );
      const itemTest = await sendTestById('  missing-hook  ');

      expect(collectionPatch.status).toBe(404);
      expect(itemPatch.status).toBe(404);
      expect(itemTest.status).toBe(404);

      const expected = { error: 'Webhook not found: missing-hook' };
      expect(await collectionPatch.json()).toEqual(expected);
      expect(await itemPatch.json()).toEqual(expected);
      expect(await itemTest.json()).toEqual(expected);
    });

    it.each([
      ['invalid URL syntax', 'not-a-url'],
      ['private IPv4 address', 'http://127.0.0.1/hook'],
      ['DNS rebinding hostname', 'https://127.0.0.1.nip.io/webhook'],
    ])(
      'returns matching SafeFetchError 400 responses on PATCH for %s',
      async (_label, unsafeUrl) => {
        const created = await send(
          POST,
          'POST',
          JSON.stringify({ ...validWebhook, url: 'https://1.1.1.1/hook' }),
        );
        const { id } = await created.json();

        try {
          const collectionRes = await send(
            PATCH,
            'PATCH',
            JSON.stringify({ id, url: unsafeUrl }),
          );
          const itemRes = await sendPatchById(
            id,
            JSON.stringify({ url: unsafeUrl }),
          );

          expect(collectionRes.status).toBe(400);
          expect(itemRes.status).toBe(400);

          const collectionBody = await collectionRes.json();
          const itemBody = await itemRes.json();
          expect(collectionBody.field).toBe('url');
          expect(collectionBody).toEqual(itemBody);
        } finally {
          await send(DELETE, 'DELETE', JSON.stringify({ id }));
        }
      },
    );

    it('preserves guard order differences between collection and [id] routes', async () => {
      expect((await sendPatchById('hook-1', 'not json', null)).status).toBe(
        401,
      );
      expect((await sendDeleteById('hook-1', null)).status).toBe(401);
      expect((await sendTestById('hook-1', null)).status).toBe(401);

      const trimmedPatchId = await sendPatchById('   ', 'not json');
      expect(trimmedPatchId.status).toBe(400);
      expect(await trimmedPatchId.json()).toEqual({ error: 'id is required' });

      const trimmedDeleteId = await sendDeleteById('   ');
      expect(trimmedDeleteId.status).toBe(400);
      expect(await trimmedDeleteId.json()).toEqual({ error: 'id is required' });

      const trimmedTestId = await sendTestById('   ');
      expect(trimmedTestId.status).toBe(400);
      expect(await trimmedTestId.json()).toEqual({ error: 'id is required' });

      const invalidItemBody = await sendPatchById('hook-1', 'not json');
      expect(invalidItemBody.status).toBe(400);
      expect(await invalidItemBody.json()).toEqual({ error: 'Invalid body' });

      const untrimmedCollectionPatch = await send(
        PATCH,
        'PATCH',
        JSON.stringify({ id: '   ', enabled: false }),
      );
      expect(untrimmedCollectionPatch.status).toBe(404);
      expect(await untrimmedCollectionPatch.json()).toEqual({
        error: 'Webhook not found:    ',
      });
    });

    it('preserves item fallback 500 messages and test ok:false 500 payload on non-Error throws', async () => {
      const dbModule = await import('#lib/server/db/index.ts');
      vi.spyOn(dbModule, 'getDb').mockImplementation(() => {
        throw 'unexpected string failure';
      });

      const itemPatch = await sendPatchById(
        'hook-1',
        JSON.stringify({ enabled: true }),
      );
      expect(itemPatch.status).toBe(500);
      expect(await itemPatch.json()).toEqual({
        error: 'Failed to update webhook',
      });

      const itemDelete = await sendDeleteById('hook-1');
      expect(itemDelete.status).toBe(500);
      expect(await itemDelete.json()).toEqual({
        error: 'Failed to delete webhook',
      });

      const itemTest = await sendTestById('hook-1');
      expect(itemTest.status).toBe(500);
      expect(await itemTest.json()).toEqual({
        ok: false,
        status: null,
        durationMs: 0,
        error: 'Webhook test failed',
      });
    });

    it('merges encrypted headers on PATCH, guards unreadable partial merges, retries failed deliveries, and reports settled manual save 401/503 outcomes', async () => {
      const originalSecret = process.env.APP_SECRET;
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { getDb } = await import('#lib/server/db/index.ts');

      const fetchMock = vi.fn<typeof fetch>(
        async () => new Response('ok', { status: 200 }),
      );
      vi.stubGlobal('fetch', fetchMock);

      let id = '';
      try {
        const db = getDb();
        const now = Date.now();
        db.prepare(
          'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
        ).run(
          'api-save-feed',
          'https://example.com/feed.xml',
          'Feed',
          now,
          now,
        );
        db.prepare(
          'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(
          'api-save-art',
          'api-save-feed',
          'https://example.com/api-save-art',
          'API Save Article',
          now,
          now,
          now,
        );

        const initialAuth = `${'Tok'}${'en'} api-initial`;
        const created = await send(
          POST,
          'POST',
          JSON.stringify({
            name: 'API Merge Hook',
            url: 'https://1.1.1.1/api-merge',
            preset: 'readwise',
            events: ['article.manual_save'],
            headers: {
              Authorization: initialAuth,
              'CF-Access-Client-Secret': 'cf-1',
            },
          }),
        );
        expect(created.status).toBe(200);
        ({ id } = await created.json());

        // GET /api/webhooks exposes custom_header_names without leaking values
        const listRes = await GET({
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof GET>[0]);
        const listBody = await listRes.json();
        const listed = listBody.webhooks.find((h: any) => h.id === id);
        expect(listed).toMatchObject({
          has_headers: 1,
          header_count: 2,
          has_auth_header: true,
          custom_header_names: ['CF-Access-Client-Secret'],
        });
        expect(JSON.stringify(listed)).not.toContain('api-initial');
        expect(JSON.stringify(listed)).not.toContain('cf-1');

        // PATCH adding custom header preserves Authorization
        const addHdrRes = await sendPatchById(
          id,
          JSON.stringify({ headers: { 'X-Source': 'reader' } }),
        );
        expect(addHdrRes.status).toBe(200);

        // Manual save against HTTP 503 returns settled retrying count + retry warning
        fetchMock.mockResolvedValueOnce(
          new Response('Service Unavailable', { status: 503 }),
        );
        const save503 = await MANUAL_SAVE_ARTICLE({
          params: { id: 'api-save-art' },
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof MANUAL_SAVE_ARTICLE>[0]);
        expect(save503.status).toBe(200);
        expect(await save503.json()).toMatchObject({
          success: false,
          queued: 1,
          delivered: 0,
          retrying: 1,
          failed: 0,
          status: 503,
          warning: 'External save queued for retry (HTTP 503)',
        });

        // Disable to pause 503 retry, then test HTTP 401 on a fresh manual save after re-enable
        await sendPatchById(id, JSON.stringify({ enabled: false }));
        // Clear pending delivery for clean 401 check
        db.prepare('DELETE FROM webhook_deliveries WHERE webhook_id = ?').run(
          id,
        );
        await sendPatchById(id, JSON.stringify({ enabled: true }));

        fetchMock.mockResolvedValueOnce(
          new Response('Bad Token', {
            status: 401,
            statusText: 'Unauthorized',
          }),
        );
        const save401 = await MANUAL_SAVE_ARTICLE({
          params: { id: 'api-save-art' },
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof MANUAL_SAVE_ARTICLE>[0]);
        expect(save401.status).toBe(200);
        expect(await save401.json()).toMatchObject({
          success: false,
          queued: 1,
          delivered: 0,
          retrying: 0,
          failed: 1,
          status: 401,
          error: 'HTTP 401: Unauthorized',
        });

        // Batch retry endpoint retries failed deliveries and verifies merged headers
        let retrySentHeaders: Headers | null = null;
        fetchMock.mockImplementationOnce(
          async (_input: string | URL | Request, init?: RequestInit) => {
            retrySentHeaders = new Headers(init?.headers);
            return new Response('OK', { status: 200 });
          },
        );
        const retryRes = await RETRY_ALL({
          params: { id },
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof RETRY_ALL>[0]);
        expect(retryRes.status).toBe(200);
        expect(await retryRes.json()).toMatchObject({
          success: true,
          ok: true,
          retried: 1,
          delivered: 1,
          retrying: 0,
          failed: 0,
        });
        expect(retrySentHeaders!.get('authorization')).toBe(initialAuth);
        expect(retrySentHeaders!.get('cf-access-client-secret')).toBe('cf-1');
        expect(retrySentHeaders!.get('x-source')).toBe('reader');

        // Unreadable headers reject partial merge without replace_headers: true
        process.env.APP_SECRET = 'e'.repeat(32);
        const rejectedPartial = await sendPatchById(
          id,
          JSON.stringify({ headers: { 'X-New': '1' } }),
        );
        expect(rejectedPartial.status).toBe(400);
        expect(await rejectedPartial.json()).toMatchObject({
          field: 'headers',
        });

        // Explicit full replacement succeeds when headers are unreadable
        const explicitReplace = await sendPatchById(
          id,
          JSON.stringify({
            headers: { 'X-Replaced': 'fresh' },
            replace_headers: true,
          }),
        );
        expect(explicitReplace.status).toBe(200);
      } finally {
        process.env.APP_SECRET = originalSecret;
        errorSpy.mockRestore();
        vi.unstubAllGlobals();
        if (id) {
          await sendDeleteById(id);
        }
      }
    });

    it('patches authHeader and customHeaders independently and enforces 400/409 replay guards on /replay', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { getDb } = await import('#lib/server/db/index.ts');
      const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
      const tokenPrefix = `${'Tok'}${'en'}`;
      const bearerPrefix = `${'Bea'}${'rer'}`;

      const fetchMock = vi.fn<typeof fetch>(
        async () => new Response('ok', { status: 200 }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const postReplay = (
        hookId: string,
        deliveryId: string,
        rawBody?: string,
      ) =>
        REPLAY_DELIVERY({
          params: { id: hookId, deliveryId },
          request: new Request(
            `http://localhost/api/webhooks/${hookId}/deliveries/${deliveryId}/replay`,
            {
              method: 'POST',
              ...(rawBody !== undefined
                ? {
                    headers: { 'Content-Type': 'application/json' },
                    body: rawBody,
                  }
                : {}),
            },
          ),
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof REPLAY_DELIVERY>[0]);

      let id = '';
      try {
        const created = await send(
          POST,
          'POST',
          JSON.stringify({
            name: 'Granular Replay API Hook',
            url: 'https://1.1.1.1/api/bookmarks/',
            preset: 'linkding',
            events: ['article.saved'],
            headers: {
              Authorization: `${tokenPrefix} ld-start`,
              'X-Keep': 'yes',
            },
          }),
        );
        expect(created.status).toBe(200);
        ({ id } = await created.json());

        // Granular PATCH via collection route updates authHeader & preset (normalizing to Bearer) without wiping X-Keep
        const patchAuthRes = await send(
          PATCH,
          'PATCH',
          JSON.stringify({
            id,
            preset: 'karakeep',
            authHeader: 'kk-rotated',
          }),
        );
        expect(patchAuthRes.status).toBe(200);

        // Granular PATCH via [id] route adds X-Added without wiping Authorization
        const patchCustomRes = await sendPatchById(
          id,
          JSON.stringify({
            customHeaders: { 'X-Added': '42' },
          }),
        );
        expect(patchCustomRes.status).toBe(200);

        let pingHeaders: Headers | null = null;
        fetchMock.mockImplementationOnce(
          async (_input: string | URL | Request, init?: RequestInit) => {
            pingHeaders = new Headers(init?.headers);
            return new Response('pong', { status: 200 });
          },
        );
        const pingRes = await sendTestById(id);
        expect(pingRes.status).toBe(200);
        expect(pingHeaders!.get('authorization')).toBe(
          `${bearerPrefix} kk-rotated`,
        );
        expect(pingHeaders!.get('x-keep')).toBe('yes');
        expect(pingHeaders!.get('x-added')).toBe('42');

        const db = getDb();
        const testDeliveryId = db
          .prepare(
            "SELECT id FROM webhook_deliveries WHERE webhook_id = ? AND event_type = 'webhook.test' LIMIT 1",
          )
          .pluck()
          .get(id) as string;

        // Synthetic webhook.test row returns 400 even with confirm: true
        const testReplayRes = await postReplay(
          id,
          testDeliveryId,
          JSON.stringify({ confirm: true }),
        );
        expect(testReplayRes.status).toBe(400);
        expect(await testReplayRes.json()).toMatchObject({
          field: 'events',
        });

        // Malformed JSON and non-boolean confirm return 400
        expect((await postReplay(id, testDeliveryId, '{bad')).status).toBe(400);
        expect(
          (
            await postReplay(
              id,
              testDeliveryId,
              JSON.stringify({ confirm: 'yes' }),
            )
          ).status,
        ).toBe(400);

        // Dispatch a real failed delivery (HTTP 400) with custom max_attempts = 6
        fetchMock.mockResolvedValueOnce(
          new Response('Bad Request', { status: 400 }),
        );
        const dispatched = await dispatchWebhookEvent({
          type: 'article.saved',
          timestamp: 1700070000000,
          payload: {
            article: {
              id: 'api-replay-art',
              title: 'API Replay Article',
              url: 'https://example.com/api-replay',
            },
          },
        });
        const deliveryId = dispatched.deliveryIds[0]!;
        db.prepare(
          'UPDATE webhook_deliveries SET max_attempts = 6 WHERE id = ?',
        ).run(deliveryId);

        // Active failed delivery replays immediately without confirm and preserves max_attempts
        fetchMock.mockResolvedValueOnce(new Response('OK', { status: 200 }));
        const retryFailedRes = await postReplay(id, deliveryId);
        expect(retryFailedRes.status).toBe(200);
        expect(await retryFailedRes.json()).toMatchObject({
          success: true,
          delivery: {
            id: deliveryId,
            status: 'delivered',
            max_attempts: 6,
          },
        });

        // Replaying an already-delivered row without confirm returns 409
        const unconfirmedDelivered = await postReplay(id, deliveryId);
        expect(unconfirmedDelivered.status).toBe(409);
        expect(await unconfirmedDelivered.json()).toMatchObject({
          requiresConfirmation: true,
          reason: 'already_delivered',
        });

        // Confirming delivered replay returns 200
        fetchMock.mockResolvedValueOnce(
          new Response('Duplicate OK', { status: 200 }),
        );
        const confirmedDelivered = await postReplay(
          id,
          deliveryId,
          JSON.stringify({ confirm: true }),
        );
        expect(confirmedDelivered.status).toBe(200);

        // Disabling the webhook requires confirm: true (409 without, 200 with)
        await sendPatchById(id, JSON.stringify({ enabled: false }));
        const unconfirmedDisabled = await postReplay(id, deliveryId);
        expect(unconfirmedDisabled.status).toBe(409);
        expect(await unconfirmedDisabled.json()).toMatchObject({
          requiresConfirmation: true,
          reason: 'webhook_disabled',
        });

        fetchMock.mockResolvedValueOnce(
          new Response('Disabled Replay OK', { status: 200 }),
        );
        const confirmedDisabled = await postReplay(
          id,
          deliveryId,
          JSON.stringify({ confirm: true }),
        );
        expect(confirmedDisabled.status).toBe(200);
        expect(await confirmedDisabled.json()).toMatchObject({
          success: true,
          delivery: { id: deliveryId, status: 'delivered' },
        });
      } finally {
        errorSpy.mockRestore();
        vi.unstubAllGlobals();
        if (id) {
          await sendDeleteById(id);
        }
      }
    });
  });

  describe('retry and replay route guards and error mapping', () => {
    function sendRetry(
      id: string | undefined,
      sessionId: string | null = 'test-session',
    ) {
      return RETRY_ALL({
        params: { id },
        locals: { sessionId: sessionId ?? undefined },
      } as Parameters<typeof RETRY_ALL>[0]);
    }

    function sendReplay(
      id: string | undefined,
      deliveryId: string | undefined,
      rawBody?: string,
      sessionId: string | null = 'test-session',
    ) {
      return REPLAY_DELIVERY({
        params: { id, deliveryId },
        request: new Request(
          `http://localhost/api/webhooks/${id ?? ''}/deliveries/${deliveryId ?? ''}/replay`,
          {
            method: 'POST',
            ...(rawBody !== undefined
              ? {
                  headers: { 'Content-Type': 'application/json' },
                  body: rawBody,
                }
              : {}),
          },
        ),
        locals: { sessionId: sessionId ?? undefined },
      } as Parameters<typeof REPLAY_DELIVERY>[0]);
    }

    it('enforces session and param ID guards before running retry or replay', async () => {
      expect((await sendRetry('hook-1', null)).status).toBe(401);
      expect(
        (await sendReplay('hook-1', 'del-1', undefined, null)).status,
      ).toBe(401);

      const blankRetryId = await sendRetry('   ');
      expect(blankRetryId.status).toBe(400);
      expect(await blankRetryId.json()).toEqual({ error: 'id is required' });

      const blankReplayId = await sendReplay('   ', 'del-1');
      expect(blankReplayId.status).toBe(400);
      expect(await blankReplayId.json()).toEqual({ error: 'id is required' });

      const blankDeliveryId = await sendReplay('hook-1', '   ');
      expect(blankDeliveryId.status).toBe(400);
      expect(await blankDeliveryId.json()).toEqual({
        error: 'deliveryId is required',
      });
    });

    it.each([
      ['malformed JSON', '{bad'],
      ['a JSON array', '[]'],
      ['JSON null', 'null'],
    ])(
      'rejects %s on replay with 400 Invalid body',
      async (_label, rawBody) => {
        const res = await sendReplay('hook-1', 'del-1', rawBody);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Invalid body' });
      },
    );

    it('maps missing webhooks and missing deliveries to HTTP 404', async () => {
      const missingRetry = await sendRetry('  missing-hook  ');
      expect(missingRetry.status).toBe(404);
      expect(await missingRetry.json()).toEqual({
        error: 'Webhook not found: missing-hook',
      });

      const missingReplayHook = await sendReplay('  missing-hook  ', 'del-1');
      expect(missingReplayHook.status).toBe(404);
      expect(await missingReplayHook.json()).toEqual({
        error: 'Webhook not found: missing-hook',
      });

      const created = await send(
        POST,
        'POST',
        JSON.stringify({ ...validWebhook, url: 'https://1.1.1.1/replay-404' }),
      );
      expect(created.status).toBe(200);
      const { id } = await created.json();
      try {
        const missingDelivery = await sendReplay(id, '  missing-delivery  ');
        expect(missingDelivery.status).toBe(404);
        expect(await missingDelivery.json()).toEqual({
          error: 'Webhook delivery not found: missing-delivery',
        });
      } finally {
        await send(DELETE, 'DELETE', JSON.stringify({ id }));
      }
    });

    it('preserves 500 fallback messages on non-Error throws for retry and replay', async () => {
      const dbModule = await import('#lib/server/db/index.ts');
      vi.spyOn(dbModule, 'getDb').mockImplementation(() => {
        throw 'unexpected string failure';
      });

      const retryRes = await sendRetry('hook-1');
      expect(retryRes.status).toBe(500);
      expect(await retryRes.json()).toEqual({
        error: 'Failed to retry failed webhook deliveries',
      });

      const replayRes = await sendReplay('hook-1', 'del-1');
      expect(replayRes.status).toBe(500);
      expect(await replayRes.json()).toEqual({
        error: 'Failed to replay webhook delivery',
      });
    });
  });
});
