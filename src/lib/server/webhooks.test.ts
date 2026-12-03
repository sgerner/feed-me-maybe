import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import dns from 'node:dns/promises';
import {
  createWebhook,
  dispatchWebhookEvent,
  deleteWebhook,
  getWebhooks,
  testWebhook,
  updateWebhook,
  validatePublicUrlWithDns,
} from './webhooks';
import { recordInteraction } from './interactions';
import { getDb } from './db';
import { createTestDb, type TestDbHandle } from './db/test-db';

describe('Webhooks', () => {
  let receivedRequest: any = null;
  let fetchMock: ReturnType<typeof vi.fn>;
  const WEBHOOK_URL = 'https://1.1.1.1/webhook';
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-webhooks-');
  });

  beforeEach(() => {
    testDb.reset();
    receivedRequest = null;
    fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      receivedRequest = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      };
      return new Response('OK', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('should register and dispatch a webhook event', async () => {
    const hookId = await createWebhook(
      'Test Hook',
      WEBHOOK_URL,
      ['article.saved'],
      'test-secret',
    );

    const event = {
      type: 'article.saved' as const,
      timestamp: Date.now(),
      payload: { article: { id: '123', title: 'Test' } },
    };

    await dispatchWebhookEvent(event);

    expect(receivedRequest).not.toBeNull();
    expect(receivedRequest.url).toBe(WEBHOOK_URL);
    expect(receivedRequest.headers.get('x-feed-me-maybe-event')).toBe(
      'article.saved',
    );
    expect(receivedRequest.headers.get('x-feed-me-maybe-timestamp')).toBe(
      String(event.timestamp),
    );
    expect(receivedRequest.headers.get('x-feed-me-maybe-signature')).toMatch(
      /^sha256=[0-9a-f]{64}$/,
    );
    expect(receivedRequest.body.type).toBe('article.saved');
    expect(receivedRequest.body.payload.article.title).toBe('Test');

    deleteWebhook(hookId);
  });

  it('does not expose webhook secrets through settings data', async () => {
    const hookId = await createWebhook(
      'Private Hook',
      WEBHOOK_URL,
      ['article.saved'],
      'test-secret',
    );
    const db = getDb();
    const stored = db
      .prepare('SELECT secret FROM webhooks WHERE id = ?')
      .get(hookId) as { secret: string };
    const publicHook = getWebhooks().find((hook) => hook.id === hookId);

    expect(stored.secret).not.toBe('test-secret');
    expect(publicHook).toMatchObject({ has_secret: 1 });
    expect(publicHook).not.toHaveProperty('secret');

    deleteWebhook(hookId);
  });

  it('does not send an unsigned event when an encrypted secret cannot be read and surfaces failure status', async () => {
    const hookId = await createWebhook('Restored Hook', WEBHOOK_URL, [
      'article.saved',
    ]);
    const db = getDb();
    db.prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(
      'v1:unreadable:secret',
      hookId,
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: { article: { id: 'test' } },
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            "SELECT message FROM app_error_logs WHERE source = 'webhooks'",
          )
          .pluck()
          .all(),
      ).toContain(
        'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      );
      const hookWithStatus = getWebhooks().find((item) => item.id === hookId);
      expect(hookWithStatus?.last_error).toContain(
        'Webhook signing secret is unreadable',
      );
    } finally {
      errorLog.mockRestore();
      deleteWebhook(hookId);
    }
  });

  it('rejects private and DNS-rebinding webhook destinations on create and update', async () => {
    await expect(
      createWebhook('Local Hook', 'http://127.0.0.1:5555/webhook', [
        'article.saved',
      ]),
    ).rejects.toThrow(/private network/i);

    await expect(
      createWebhook('Nip Rebind Hook', 'http://127.0.0.1.nip.io/webhook', [
        'article.saved',
      ]),
    ).rejects.toThrow(/private network/i);

    const lookupSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '10.0.0.8', family: 4 }] as never);
    await expect(
      validatePublicUrlWithDns('https://rebind.example.com/webhook'),
    ).rejects.toThrow(/private network/i);
    lookupSpy.mockRestore();

    const hookId = await createWebhook('Public Hook', WEBHOOK_URL, [
      'article.saved',
    ]);
    await expect(
      updateWebhook(hookId, { url: 'http://localhost/webhook' }),
    ).rejects.toThrow(/private network/i);
    await expect(
      updateWebhook(hookId, { url: 'https://192.168.1.1.sslip.io/webhook' }),
    ).rejects.toThrow(/private network/i);
    deleteWebhook(hookId);
  });

  it('sends a signed test payload and clears failure status when recovery succeeds', async () => {
    const hookId = await createWebhook(
      'Test Ping Hook',
      WEBHOOK_URL,
      ['article.saved'],
      'ping-secret',
    );

    fetchMock.mockResolvedValueOnce(
      new Response('Server Error', { status: 503, statusText: 'Unavailable' }),
    );
    const failedTest = await testWebhook(hookId);
    expect(failedTest.ok).toBe(false);
    expect(failedTest.status).toBe(503);
    expect(failedTest.error).toContain('HTTP 503');
    expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toContain(
      'HTTP 503',
    );

    const okTest = await testWebhook(hookId);
    expect(okTest.ok).toBe(true);
    expect(okTest.status).toBe(200);
    expect(okTest.error).toBeNull();
    expect(receivedRequest.headers.get('x-feed-me-maybe-event')).toBe(
      'webhook.test',
    );
    expect(receivedRequest.headers.get('x-feed-me-maybe-signature')).toMatch(
      /^sha256=[0-9a-f]{64}$/,
    );
    expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();

    deleteWebhook(hookId);
  });

  it('isolates failure diagnostics between webhooks sharing the same origin', async () => {
    const failingUrl = 'https://1.1.1.1/failing-hook';
    const healthyUrl = 'https://1.1.1.1/healthy-hook';
    const failingId = await createWebhook('Failing Hook', failingUrl, [
      'article.saved',
    ]);
    const healthyId = await createWebhook('Healthy Hook', healthyUrl, [
      'article.saved',
    ]);

    fetchMock.mockImplementation(async (input: string | URL) => {
      if (String(input) === failingUrl) {
        return new Response('Bad Gateway', {
          status: 502,
          statusText: 'Bad Gateway',
        });
      }
      return new Response('OK', { status: 200 });
    });

    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: { article: { id: 'same-origin' } },
      });

      const hooks = getWebhooks();
      const failingHook = hooks.find((hook) => hook.id === failingId);
      const healthyHook = hooks.find((hook) => hook.id === healthyId);

      expect(failingHook?.last_error).toContain('HTTP 502');
      expect(healthyHook?.last_error).toBeNull();
      expect(healthyHook?.last_failure).toBeNull();
    } finally {
      errorLog.mockRestore();
      deleteWebhook(failingId);
      deleteWebhook(healthyId);
    }
  });

  it('clears id-attributed errors and preserves ambiguous legacy target errors', async () => {
    const db = getDb();
    const firstOriginUrl = 'https://1.1.1.1/legacy-hook';
    const secondOriginUrl = 'https://8.8.8.8/migrated-hook';
    const hookId = await createWebhook('Legacy Hook', firstOriginUrl, [
      'article.saved',
    ]);
    const siblingId = await createWebhook(
      'Attributed Sibling',
      'https://1.1.1.1/sibling-hook',
      ['article.saved'],
    );

    const insertError = db.prepare(
      'INSERT INTO app_error_logs (id, source, message, details, path, method, stack, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertError.run(
      'legacy-err-1',
      'webhook.dispatch',
      'Legacy HTTP 500',
      JSON.stringify({ target: 'https://1.1.1.1', event: 'article.saved' }),
      '',
      '',
      '',
      Date.now(),
    );
    expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();
    expect(
      getWebhooks().find((h) => h.id === siblingId)?.last_error,
    ).toBeNull();

    insertError.run(
      'attributed-hook-err',
      'webhooks',
      'Hook HTTP 502',
      JSON.stringify({
        webhookId: hookId,
        target: 'https://1.1.1.1',
        event: 'article.saved',
      }),
      '',
      '',
      '',
      Date.now(),
    );
    insertError.run(
      'attributed-sibling-err',
      'webhooks',
      'Sibling HTTP 504',
      JSON.stringify({
        webhookId: siblingId,
        target: 'https://1.1.1.1',
        event: 'article.saved',
      }),
      '',
      '',
      '',
      Date.now(),
    );

    expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBe(
      'Hook HTTP 502',
    );

    // Recovery clears this hook's attributed row but leaves ambiguous legacy and sibling diagnostics intact.
    const recovery = await testWebhook(hookId);
    expect(recovery.ok).toBe(true);
    expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();
    expect(getWebhooks().find((h) => h.id === siblingId)?.last_error).toBe(
      'Sibling HTTP 504',
    );
    expect(
      db
        .prepare('SELECT id FROM app_error_logs WHERE id IN (?, ?, ?)')
        .pluck()
        .all('legacy-err-1', 'attributed-hook-err', 'attributed-sibling-err')
        .sort(),
    ).toEqual(['attributed-sibling-err', 'legacy-err-1']);

    // A URL change must not clear the shared old-origin legacy diagnostic.
    insertError.run(
      'legacy-old-origin',
      'webhook.dispatch',
      'Old origin error',
      JSON.stringify({ target: 'https://1.1.1.1', event: 'article.saved' }),
      '',
      '',
      '',
      Date.now(),
    );
    await updateWebhook(hookId, { url: secondOriginUrl });
    expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();
    expect(
      db
        .prepare('SELECT id FROM app_error_logs WHERE id IN (?, ?)')
        .pluck()
        .all('legacy-err-1', 'legacy-old-origin')
        .sort(),
    ).toEqual(['legacy-err-1', 'legacy-old-origin']);

    // Once the new origin is uniquely owned, a configuration update can clear its legacy row.
    insertError.run(
      'legacy-new-origin',
      'webhook.dispatch',
      'New origin error',
      JSON.stringify({ target: 'https://8.8.8.8', event: 'article.saved' }),
      '',
      '',
      '',
      Date.now(),
    );
    await updateWebhook(hookId, { name: 'Updated Legacy Hook' });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM app_error_logs WHERE id = ?')
        .pluck()
        .get('legacy-new-origin'),
    ).toBe(0);

    // Deletion clears unattributed legacy errors for the deleted webhook's origin
    insertError.run(
      'legacy-delete-origin',
      'webhook.dispatch',
      'Delete origin error',
      JSON.stringify({ target: 'https://8.8.8.8', event: 'article.saved' }),
      '',
      '',
      '',
      Date.now(),
    );
    deleteWebhook(hookId);
    expect(
      db
        .prepare('SELECT COUNT(*) FROM app_error_logs WHERE id = ?')
        .pluck()
        .get('legacy-delete-origin'),
    ).toBe(0);

    deleteWebhook(siblingId);
  });

  it('surfaces APP_SECRET mismatches immediately, preserves plaintext secrets, and skips clearing errors on enabled toggles or unreadable secrets', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'a'.repeat(32);

    const encryptedHookId = await createWebhook(
      'Encrypted Hook',
      WEBHOOK_URL,
      ['article.saved'],
      'restored-secret',
    );
    const plaintextHookId = await createWebhook('Plaintext Hook', WEBHOOK_URL, [
      'article.saved',
    ]);
    const db = getDb();
    db.prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(
      'legacy-plaintext-secret',
      plaintextHookId,
    );

    try {
      expect(getWebhooks().find((h) => h.id === encryptedHookId)).toMatchObject(
        {
          has_secret: 1,
          secret_unreadable: false,
          last_error: null,
        },
      );

      // Simulate backup restore under a different APP_SECRET
      process.env.APP_SECRET = 'b'.repeat(32);

      const hooksAfterMismatch = getWebhooks();
      const mismatchedHook = hooksAfterMismatch.find(
        (h) => h.id === encryptedHookId,
      );
      const plaintextHook = hooksAfterMismatch.find(
        (h) => h.id === plaintextHookId,
      );

      expect(mismatchedHook).not.toHaveProperty('secret');
      expect(mismatchedHook).toMatchObject({
        has_secret: 0,
        secret_unreadable: true,
        last_error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      });
      expect(plaintextHook).toMatchObject({
        has_secret: 1,
        secret_unreadable: false,
        last_error: null,
      });

      // Record a failure, then verify updating non-secret fields while secret stays unreadable skips clearWebhookErrors
      await testWebhook(encryptedHookId);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_error_logs WHERE json_extract(details, '$.webhookId') = ?",
          )
          .pluck()
          .get(encryptedHookId),
      ).toBe(1);

      await updateWebhook(encryptedHookId, { name: 'Still Unreadable' });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_error_logs WHERE json_extract(details, '$.webhookId') = ?",
          )
          .pluck()
          .get(encryptedHookId),
      ).toBe(1);
      expect(getWebhooks().find((h) => h.id === encryptedHookId)).toMatchObject(
        {
          has_secret: 0,
          secret_unreadable: true,
          last_error:
            'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
        },
      );

      // Clearing the secret removes the unreadable secret and clears stored errors
      await updateWebhook(encryptedHookId, { secret: null });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_error_logs WHERE json_extract(details, '$.webhookId') = ?",
          )
          .pluck()
          .get(encryptedHookId),
      ).toBe(0);
      expect(getWebhooks().find((h) => h.id === encryptedHookId)).toMatchObject(
        {
          has_secret: 0,
          secret_unreadable: false,
          last_error: null,
        },
      );

      // Enabled toggles do not wipe delivery errors
      fetchMock.mockResolvedValueOnce(
        new Response('Gateway Timeout', {
          status: 504,
          statusText: 'Gateway Timeout',
        }),
      );
      await testWebhook(plaintextHookId);
      expect(
        getWebhooks().find((h) => h.id === plaintextHookId)?.last_error,
      ).toContain('HTTP 504');

      await updateWebhook(plaintextHookId, { enabled: false });
      expect(
        getWebhooks().find((h) => h.id === plaintextHookId)?.last_error,
      ).toContain('HTTP 504');
    } finally {
      process.env.APP_SECRET = originalSecret;
      deleteWebhook(encryptedHookId);
      deleteWebhook(plaintextHookId);
    }
  });

  it('should not dispatch if event type is not subscribed', async () => {
    const hookId = await createWebhook('Test Hook', WEBHOOK_URL, [
      'other.event',
    ]);

    const event = {
      type: 'article.saved' as const,
      timestamp: Date.now(),
      payload: { article: { id: '123' } },
    };

    await dispatchWebhookEvent(event);

    expect(receivedRequest).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    deleteWebhook(hookId);
  });

  it('should trigger webhook when article is saved via recordInteraction', async () => {
    const db = getDb();
    db.prepare(
      'INSERT OR IGNORE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('test-feed', 'http://test.com', 'Test Feed', Date.now(), Date.now());
    db.prepare(
      'INSERT OR IGNORE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'test-article',
      'test-feed',
      'http://test.com/a1',
      'Test Article',
      Date.now(),
      Date.now(),
      Date.now(),
    );

    const hookId = await createWebhook('Integration Hook', WEBHOOK_URL, [
      'article.saved',
    ]);

    recordInteraction('test-article', 'save');

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(receivedRequest).not.toBeNull();
    expect(receivedRequest.headers.get('x-feed-me-maybe-event')).toBe(
      'article.saved',
    );
    expect(receivedRequest.body.payload.article.id).toBe('test-article');

    deleteWebhook(hookId);
  });
});
