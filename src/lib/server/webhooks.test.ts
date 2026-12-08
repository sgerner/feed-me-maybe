import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from 'vitest';
import dns from 'node:dns/promises';
import {
  createWebhook,
  dispatchManualArticleSave,
  dispatchWebhookEvent,
  dispatchWebhookEventsBatch,
  deleteWebhook,
  enqueueWebhookEventsBatch,
  getWebhooks,
  reconcileWebhookDeliveries,
  replayWebhookDelivery,
  retryFailedWebhookDeliveries,
  testWebhook,
  updateWebhook,
  validatePublicUrlWithDns,
} from './webhooks';
import {
  reclaimInterruptedProcessingJobs,
  recoverAbandonedJobs,
  runDueJobs,
  WEBHOOK_DELIVER_JOB_TYPE,
  WEBHOOK_DELIVER_LEASE_MS,
} from './feed/job-queue';
import { pruneOperationalHistory } from './logging';
import { recordInteraction } from './interactions';
import { getDb } from './db';
import { createTestDb, type TestDbHandle } from './db/test-db';

describe('Webhooks', () => {
  let receivedRequest: any = null;
  let fetchMock: Mock<(...args: any[]) => any>;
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
      const dispatchResult = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: { article: { id: 'test' } },
      });

      expect(dispatchResult.queued).toBe(0);
      expect(dispatchResult.failed).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        db
          .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'webhook_deliver'")
          .pluck()
          .get(),
      ).toBe(0);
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

  it('formats payloads for Linkding, Karakeep, Wallabag, and Readwise Reader presets with encrypted custom headers', async () => {
    const db = getDb();
    const articlePayload = {
      article: {
        id: 'preset-art',
        url: 'https://example.com/deep-dive',
        title: 'Systems Deep Dive',
        author: 'Ada Lovelace',
        summary: 'Concise summary',
        content: '<p>Full body</p>',
        feed_title: 'Systems Weekly',
      },
      feed: {
        id: 'feed-1',
        title: 'Systems Weekly',
        url: 'https://example.com/rss.xml',
      },
    };

    const presets: Array<{
      preset: string;
      headers: Record<string, string>;
      checkBody: (body: Record<string, unknown>) => void;
    }> = [
      {
        preset: 'linkding',
        headers: { Authorization: 'Token ld-secret-token' },
        checkBody: (body) => {
          expect(body).toMatchObject({
            url: 'https://example.com/deep-dive',
            title: 'Systems Deep Dive',
            description: 'Concise summary',
          });
        },
      },
      {
        preset: 'karakeep',
        headers: { Authorization: 'Bearer kk-api-key' },
        checkBody: (body) => {
          expect(body).toMatchObject({
            type: 'link',
            url: 'https://example.com/deep-dive',
            title: 'Systems Deep Dive',
          });
        },
      },
      {
        preset: 'wallabag',
        headers: { Authorization: 'Bearer wb-oauth-token' },
        checkBody: (body) => {
          expect(body).toMatchObject({
            url: 'https://example.com/deep-dive',
            title: 'Systems Deep Dive',
            content: '<p>Full body</p>',
          });
        },
      },
      {
        preset: 'readwise',
        headers: {
          Authorization: 'Token rw-access-token',
          'X-Custom-Tag': 'rss',
        },
        checkBody: (body) => {
          expect(body).toMatchObject({
            url: 'https://example.com/deep-dive',
            title: 'Systems Deep Dive',
            summary: 'Concise summary',
            author: 'Ada Lovelace',
            saved_using: 'Feed Me Maybe',
          });
        },
      },
    ];

    for (const item of presets) {
      receivedRequest = null;
      const hookId = await createWebhook(
        `Preset ${item.preset}`,
        WEBHOOK_URL,
        ['article.manual_save'],
        undefined,
        { preset: item.preset, headers: item.headers },
      );

      const rawRow = db
        .prepare('SELECT preset, headers FROM webhooks WHERE id = ?')
        .get(hookId) as { preset: string; headers: string };
      expect(rawRow.preset).toBe(item.preset);
      expect(rawRow.headers).toMatch(/^v1:/);
      expect(rawRow.headers).not.toContain(
        Object.values(item.headers)[0] as string,
      );

      const publicHook = getWebhooks().find((h) => h.id === hookId);
      expect(publicHook).toMatchObject({
        preset: item.preset,
        has_headers: 1,
      });
      expect(publicHook).not.toHaveProperty('headers');

      await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: Date.now(),
        payload: articlePayload,
      });

      expect(receivedRequest).not.toBeNull();
      expect(receivedRequest.headers.get('authorization')).toBe(
        item.headers.Authorization,
      );
      if (item.headers['X-Custom-Tag']) {
        expect(receivedRequest.headers.get('x-custom-tag')).toBe('rss');
      }
      item.checkBody(receivedRequest.body);
      deleteWebhook(hookId);
    }
  });

  it('fails immediately without sending unauthenticated requests when encrypted headers cannot be decrypted', async () => {
    const hookId = await createWebhook(
      'Corrupted Header Hook',
      WEBHOOK_URL,
      ['article.saved'],
      undefined,
      {
        preset: 'linkding',
        headers: { Authorization: 'Token super-secret' },
      },
    );
    const db = getDb();
    db.prepare('UPDATE webhooks SET headers = ? WHERE id = ?').run(
      'v1:broken:ciphertext',
      hookId,
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: {
          article: { id: 'a1', url: 'https://example.com/a1', title: 'A1' },
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      const hook = getWebhooks().find((h) => h.id === hookId);
      expect(hook?.last_error).toContain('Webhook headers are unreadable');
      expect(hook?.deliveries[0]?.status).toBe('failed');
    } finally {
      errorLog.mockRestore();
      deleteWebhook(hookId);
    }
  });

  it('retries 503 and 429 deliveries with exponential backoff, fails 400 permanently, and recovers in-flight processing deliveries', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = getDb();
    try {
      const retryHookId = await createWebhook('Retry Hook', WEBHOOK_URL, [
        'article.saved',
      ]);

      fetchMock.mockResolvedValueOnce(
        new Response('Unavailable', { status: 503 }),
      );
      const { deliveryIds } = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: {
          article: {
            id: 'retry-1',
            url: 'https://example.com/r1',
            title: 'R1',
          },
        },
      });
      expect(deliveryIds).toHaveLength(1);
      const deliveryId = deliveryIds[0]!;

      let hook = getWebhooks().find((h) => h.id === retryHookId)!;
      expect(hook.deliveries[0]).toMatchObject({
        id: deliveryId,
        status: 'retrying',
        attempts: 1,
        response_status: 503,
      });
      expect(hook.deliveries[0]?.next_retry_at).toBeGreaterThan(Date.now());

      // Advance past retry schedule and run due jobs: succeeds on attempt 2
      await runDueJobs({
        now: Date.now() + 60_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });

      hook = getWebhooks().find((h) => h.id === retryHookId)!;
      expect(hook.deliveries[0]).toMatchObject({
        id: deliveryId,
        status: 'delivered',
        attempts: 2,
        response_status: 200,
      });

      // Permanent 400 fails immediately without retries
      fetchMock.mockResolvedValueOnce(
        new Response('Bad Request', { status: 400 }),
      );
      const perm = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: {
          article: { id: 'perm-1', url: 'https://example.com/p1', title: 'P1' },
        },
      });
      const permDelivery = getWebhooks()
        .find((h) => h.id === retryHookId)!
        .deliveries.find((d) => d.id === perm.deliveryIds[0]);
      expect(permDelivery).toMatchObject({
        status: 'failed',
        attempts: 1,
        response_status: 400,
      });
      expect(permDelivery?.next_retry_at).toBeNull();

      // Simulate restart mid-delivery (job & delivery stuck in 'processing')
      const crashDeliveryId = 'crash-delivery-1';
      const crashJobId = 'crash-job-1';
      const now = Date.now();
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, started_at, created_at)
         VALUES (?, ?, 'processing', ?, 1, 4, ?, ?, ?)`,
      ).run(
        crashJobId,
        WEBHOOK_DELIVER_JOB_TYPE,
        JSON.stringify({ deliveryId: crashDeliveryId, webhookId: retryHookId }),
        now - 5_000,
        now - 5_000,
        now - 5_000,
      );
      db.prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, job_id, event_type, payload, status, attempts, max_attempts, error_message, created_at, updated_at)
         VALUES (?, ?, ?, 'article.saved', ?, 'processing', 1, 4, '', ?, ?)`,
      ).run(
        crashDeliveryId,
        retryHookId,
        crashJobId,
        JSON.stringify({
          type: 'article.saved',
          timestamp: now,
          payload: {
            article: { id: 'crash-art', url: 'https://example.com/c' },
          },
        }),
        now - 5_000,
        now - 5_000,
      );

      const recovery = reclaimInterruptedProcessingJobs(now);
      expect(recovery.jobsRequeued).toBe(1);

      const afterRecovery = db
        .prepare(
          'SELECT status, error_message, next_retry_at, response_status, duration_ms FROM webhook_deliveries WHERE id = ?',
        )
        .get(crashDeliveryId) as {
        status: string;
        error_message: string;
        next_retry_at: number | null;
        response_status: number | null;
        duration_ms: number | null;
      };
      expect(afterRecovery).toEqual({
        status: 'queued',
        error_message: '',
        next_retry_at: null,
        response_status: null,
        duration_ms: null,
      });
      expect(
        db
          .prepare(
            'SELECT status, attempts, error_message FROM jobs WHERE id = ?',
          )
          .get(crashJobId),
      ).toEqual({
        status: 'queued',
        attempts: 0,
        error_message: '',
      });

      await runDueJobs({
        now: now + 1_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      const recoveredDelivery = db
        .prepare('SELECT status, attempts FROM webhook_deliveries WHERE id = ?')
        .get(crashDeliveryId) as { status: string; attempts: number };
      expect(recoveredDelivery).toEqual({ status: 'delivered', attempts: 1 });

      deleteWebhook(retryHookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('retains failure logs and failed deliveries after a 200 test ping and replays stored payloads', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = getDb();
    try {
      const hookId = await createWebhook('Replay Hook', WEBHOOK_URL, [
        'article.manual_save',
      ]);

      fetchMock.mockResolvedValueOnce(
        new Response('Bad Gateway', { status: 400 }),
      );
      const failed = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700000000000,
        payload: {
          article: {
            id: 'replay-art',
            title: 'Replayable Story',
            url: 'https://example.com/replay',
          },
        },
      });
      const failedDeliveryId = failed.deliveryIds[0]!;

      // Send a successful 200 test ping
      const ping = await testWebhook(hookId);
      expect(ping.ok).toBe(true);

      // Historical failure log in app_error_logs and failed delivery row MUST still exist
      const storedErrorLogs = db
        .prepare(
          "SELECT message FROM app_error_logs WHERE source = 'webhooks' AND details LIKE ?",
        )
        .pluck()
        .all(`%${failedDeliveryId}%`) as string[];
      expect(storedErrorLogs.length).toBeGreaterThanOrEqual(1);

      const hookAfterPing = getWebhooks().find((h) => h.id === hookId)!;
      expect(hookAfterPing.failed_deliveries_count).toBe(1);
      const retainedFailed = hookAfterPing.deliveries.find(
        (d) => d.id === failedDeliveryId,
      );
      expect(retainedFailed?.status).toBe('failed');

      // Replay the failed delivery when destination returns 200
      receivedRequest = null;
      const replayed = await replayWebhookDelivery(hookId, failedDeliveryId);
      expect(replayed.status).toBe('delivered');
      expect(replayed.response_status).toBe(200);
      expect(receivedRequest.body.payload.article.title).toBe(
        'Replayable Story',
      );

      deleteWebhook(hookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('dispatches article.manual_save for unread and already-saved articles without altering articles.saved, and prunes 30-day history', async () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, site_url, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'manual-feed',
      'https://example.com/manual.xml',
      'Manual Feed',
      'https://example.com',
      'Research',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, read, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)',
    ).run(
      'unread-unsaved',
      'manual-feed',
      'https://example.com/u1',
      'Unread Unsaved Story',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?)',
    ).run(
      'already-saved',
      'manual-feed',
      'https://example.com/s1',
      'Already Saved Story',
      now,
      now,
      now,
      now,
    );

    const hookId = await createWebhook('Manual Save Hook', WEBHOOK_URL, [
      'article.manual_save',
    ]);

    await dispatchManualArticleSave('unread-unsaved');
    expect(receivedRequest.headers.get('x-feed-me-maybe-event')).toBe(
      'article.manual_save',
    );
    expect(receivedRequest.body.payload.article).toMatchObject({
      id: 'unread-unsaved',
      feed_title: 'Manual Feed',
      feed_category: 'Research',
    });
    expect(
      db
        .prepare('SELECT read, saved FROM articles WHERE id = ?')
        .get('unread-unsaved'),
    ).toEqual({ read: 0, saved: 0 });

    await dispatchManualArticleSave('already-saved');
    expect(receivedRequest.body.payload.article.id).toBe('already-saved');
    expect(
      db
        .prepare('SELECT read, saved FROM articles WHERE id = ?')
        .get('already-saved'),
    ).toEqual({ read: 1, saved: 1 });

    // Insert 31-day-old finished webhook_deliver job and delivery on an active webhook (which already has newer delivered rows)
    // and verify pruneOperationalHistory cleans older rows while retaining newest terminal + newest delivered rows per webhook.
    const thirtyOneDaysAgo = now - 31 * 24 * 60 * 60 * 1000;
    const thirtyTwoDaysAgo = now - 32 * 24 * 60 * 60 * 1000;
    const thirtyFiveDaysAgo = now - 35 * 24 * 60 * 60 * 1000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES ('old-wh-job', ?, 'completed', '{}', 1, 4, ?, ?)`,
    ).run(WEBHOOK_DELIVER_JOB_TYPE, thirtyOneDaysAgo, thirtyOneDaysAgo);
    db.prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, job_id, event_type, payload, status, attempts, max_attempts, completed_at, created_at, updated_at)
       VALUES ('old-wh-del', ?, NULL, 'article.manual_save', '{}', 'delivered', 1, 4, ?, ?, ?)`,
    ).run(hookId, thirtyOneDaysAgo, thirtyOneDaysAgo, thirtyOneDaysAgo);

    const quietHookId = await createWebhook('Quiet Pruning Hook', WEBHOOK_URL, [
      'article.saved',
    ]);
    db.prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, job_id, event_type, payload, status, attempts, max_attempts, response_status, error_message, completed_at, created_at, updated_at)
       VALUES ('quiet-oldest-ok', ?, NULL, 'article.saved', '{}', 'delivered', 1, 4, 200, '', ?, ?, ?),
              ('quiet-latest-ok', ?, NULL, 'article.saved', '{}', 'delivered', 1, 4, 200, '', ?, ?, ?),
              ('quiet-latest-fail', ?, NULL, 'article.saved', '{}', 'failed', 4, 4, 502, 'HTTP 502: Bad Gateway', ?, ?, ?)`,
    ).run(
      quietHookId,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      quietHookId,
      thirtyTwoDaysAgo,
      thirtyTwoDaysAgo,
      thirtyTwoDaysAgo,
      quietHookId,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
    );
    db.prepare(
      `INSERT INTO app_error_logs (id, source, message, details, path, method, stack, created_at)
       VALUES ('quiet-old-err', 'webhooks', 'HTTP 502: Bad Gateway', ?, '', '', '', ?)`,
    ).run(
      JSON.stringify({
        webhookId: quietHookId,
        deliveryId: 'quiet-latest-fail',
        target: 'https://1.1.1.1',
        event: 'article.saved',
      }),
      thirtyOneDaysAgo,
    );

    pruneOperationalHistory(now);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'old-wh-job'").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare("SELECT id FROM webhook_deliveries WHERE id = 'old-wh-del'")
        .get(),
    ).toBeUndefined();
    expect(
      db
        .prepare("SELECT id FROM app_error_logs WHERE id = 'quiet-old-err'")
        .get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          'SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY updated_at ASC',
        )
        .pluck()
        .all(quietHookId),
    ).toEqual(['quiet-latest-ok', 'quiet-latest-fail']);

    // Even after 30-day app_error_logs cleanup (and across enabled toggles), the retained failed delivery keeps surfacing.
    await updateWebhook(quietHookId, { enabled: false });
    await updateWebhook(quietHookId, { enabled: true });
    const quietHookAfterPrune = getWebhooks().find(
      (h) => h.id === quietHookId,
    )!;
    expect(quietHookAfterPrune.last_error).toBe('HTTP 502: Bad Gateway');
    expect(quietHookAfterPrune.last_failure).toMatchObject({
      message: 'HTTP 502: Bad Gateway',
      status: 'failed',
      event: 'article.saved',
      attempts: 4,
      maxAttempts: 4,
      responseStatus: 502,
    });

    // Deleting the webhook cascades retained webhook_deliveries rows.
    deleteWebhook(quietHookId);
    expect(
      db
        .prepare('SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ?')
        .pluck()
        .get(quietHookId),
    ).toBe(0);

    deleteWebhook(hookId);
  });

  it('clears stale HTTP metadata on lease expiry, logs terminal lease timeouts, and keeps active failures visible while new deliveries are queued', async () => {
    const db = getDb();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { enqueueWebhookEventsBatch } = await import('./webhooks');
    try {
      const hookId = await createWebhook('Lease & Masking Hook', WEBHOOK_URL, [
        'article.saved',
      ]);
      const baseNow = Date.now();

      // Attempt 1 fails with HTTP 502 and records response_status + duration_ms.
      fetchMock.mockResolvedValueOnce(
        new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' }),
      );
      const first = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: baseNow,
        payload: {
          article: {
            id: 'lease-timeout-art',
            title: 'Lease Timeout Story',
            url: 'https://example.com/lease-timeout',
          },
        },
      });
      const deliveryId = first.deliveryIds[0]!;
      const afterAttempt1 = db
        .prepare(
          'SELECT job_id, status, attempts, response_status, duration_ms, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(deliveryId) as {
        job_id: string;
        status: string;
        attempts: number;
        response_status: number | null;
        duration_ms: number | null;
        next_retry_at: number;
      };
      expect(afterAttempt1).toMatchObject({
        status: 'retrying',
        attempts: 1,
        response_status: 502,
      });
      expect(afterAttempt1.duration_ms).not.toBeNull();

      // Simulate Attempt 2 starting and its lease expiring without an HTTP response:
      // response_status and duration_ms must both clear to null.
      const attempt2Start = afterAttempt1.next_retry_at + 1_000;
      db.prepare(
        `UPDATE jobs SET status = 'processing', attempts = 2, started_at = ? WHERE id = ?`,
      ).run(attempt2Start, afterAttempt1.job_id);
      db.prepare(
        `UPDATE webhook_deliveries SET status = 'processing', attempts = 2, duration_ms = 145, updated_at = ? WHERE id = ?`,
      ).run(attempt2Start, deliveryId);

      const attempt2Expiry = attempt2Start + WEBHOOK_DELIVER_LEASE_MS + 1_000;
      expect(recoverAbandonedJobs(attempt2Expiry)).toMatchObject({
        jobsRequeued: 1,
        jobsFailed: 0,
      });
      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status, duration_ms FROM webhook_deliveries WHERE id = ?',
          )
          .get(deliveryId),
      ).toEqual({
        status: 'retrying',
        attempts: 2,
        response_status: null,
        duration_ms: null,
      });

      // Simulate final Attempt 4 starting (with stale 502/duration metadata) and exhausting max_attempts on lease expiry.
      db.prepare('DELETE FROM app_error_logs').run();
      const attempt4Start = attempt2Expiry + 120_000;
      db.prepare(
        `UPDATE jobs SET status = 'processing', attempts = 4, started_at = ? WHERE id = ?`,
      ).run(attempt4Start, afterAttempt1.job_id);
      db.prepare(
        `UPDATE webhook_deliveries SET status = 'processing', attempts = 4, response_status = 502, duration_ms = 210, updated_at = ? WHERE id = ?`,
      ).run(attempt4Start, deliveryId);

      const attempt4Expiry = attempt4Start + WEBHOOK_DELIVER_LEASE_MS + 1_000;
      expect(recoverAbandonedJobs(attempt4Expiry)).toMatchObject({
        jobsRequeued: 0,
        jobsFailed: 1,
      });
      const afterFinalExpiry = db
        .prepare(
          'SELECT status, attempts, response_status, duration_ms, next_retry_at, error_message FROM webhook_deliveries WHERE id = ?',
        )
        .get(deliveryId) as {
        status: string;
        attempts: number;
        response_status: number | null;
        duration_ms: number | null;
        next_retry_at: number | null;
        error_message: string;
      };
      expect(afterFinalExpiry).toMatchObject({
        status: 'failed',
        attempts: 4,
        response_status: null,
        duration_ms: null,
        next_retry_at: null,
      });
      expect(afterFinalExpiry.error_message).toContain('lease expired');

      const loggedRows = db
        .prepare(
          'SELECT source, message, details FROM app_error_logs ORDER BY source ASC',
        )
        .all() as Array<{ source: string; message: string; details: string }>;
      expect(loggedRows.map((row) => row.source)).toEqual([
        'jobs.worker',
        'webhooks',
      ]);
      expect(JSON.parse(loggedRows[0]!.details)).toMatchObject({
        jobId: afterAttempt1.job_id,
        jobType: WEBHOOK_DELIVER_JOB_TYPE,
        attempts: 4,
        disposition: 'failed',
        webhookId: hookId,
        deliveryId,
      });
      expect(JSON.parse(loggedRows[1]!.details)).toMatchObject({
        webhookId: hookId,
        deliveryId,
        target: 'https://1.1.1.1',
        event: 'article.saved',
        attempt: 4,
      });

      // Enqueueing a new 'queued' delivery (and claiming it as 'processing') must NOT mask the active failure.
      const nextQueued = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: attempt4Expiry + 5_000,
          payload: {
            article: {
              id: 'queued-successor-art',
              title: 'Queued Successor Story',
              url: 'https://example.com/queued-successor',
            },
          },
        },
      ]);
      const nextDeliveryId = nextQueued.deliveryIds[0]!;
      expect(getWebhooks().find((h) => h.id === hookId)).toMatchObject({
        last_error: afterFinalExpiry.error_message,
        last_failure: {
          message: afterFinalExpiry.error_message,
          status: 'failed',
          attempts: 4,
          maxAttempts: 4,
        },
      });

      db.prepare(
        `UPDATE webhook_deliveries SET status = 'processing', attempts = 1, updated_at = ? WHERE id = ?`,
      ).run(attempt4Expiry + 6_000, nextDeliveryId);
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBe(
        afterFinalExpiry.error_message,
      );

      // Once the new delivery succeeds, activeFailure clears.
      await runDueJobs({
        now: attempt4Expiry + 7_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();

      deleteWebhook(hookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('surfaces unreadable signing secrets and headers before enqueueing or replaying while isolating healthy same-origin webhooks', async () => {
    const db = getDb();
    const originalSecret = process.env.APP_SECRET;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      process.env.APP_SECRET = 'd'.repeat(32);
      const brokenSecretHookId = await createWebhook(
        'Broken Secret Hook',
        'https://1.1.1.1/broken-secret',
        ['article.saved'],
        'rotated-secret-value',
      );
      const brokenHeadersHookId = await createWebhook(
        'Broken Headers Hook',
        'https://1.1.1.1/broken-headers',
        ['article.saved'],
        undefined,
        {
          preset: 'linkding',
          headers: { Authorization: 'Token secret-token' },
        },
      );

      // Rotate APP_SECRET so the two earlier hooks cannot decrypt their credentials,
      // then register a healthy sibling on the exact same https://1.1.1.1 origin.
      process.env.APP_SECRET = 'e'.repeat(32);
      const healthySiblingId = await createWebhook(
        'Healthy Sibling Hook',
        'https://1.1.1.1/healthy-sibling',
        ['article.saved'],
        'current-valid-secret',
      );

      // Before enqueueing or sending, getWebhooks() surfaces unreadable credentials per-webhook only.
      const initialHooks = getWebhooks();
      expect(
        initialHooks.find((h) => h.id === brokenSecretHookId),
      ).toMatchObject({
        has_secret: 0,
        secret_unreadable: true,
        last_error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      });
      expect(
        initialHooks.find((h) => h.id === brokenHeadersHookId),
      ).toMatchObject({
        has_headers: 0,
        headers_unreadable: true,
        last_error:
          'Webhook headers are unreadable. Restore APP_SECRET or replace the encrypted headers.',
      });
      expect(initialHooks.find((h) => h.id === healthySiblingId)).toMatchObject(
        {
          has_secret: 1,
          secret_unreadable: false,
          headers_unreadable: false,
          last_error: null,
        },
      );

      const { enqueueWebhookEventsBatch } = await import('./webhooks');
      const enqueued = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: 1700000005000,
          payload: {
            article: {
              id: 'pre-enqueue-art',
              title: 'Pre-Enqueue Check',
              url: 'https://example.com/pre-enqueue',
            },
          },
        },
      ]);

      // Unreadable hooks fail BEFORE enqueueing into `jobs`; only the healthy sibling is queued.
      expect(enqueued.queued).toBe(1);
      expect(enqueued.failed).toBe(2);
      const queuedJobs = db
        .prepare(
          "SELECT json_extract(payload, '$.webhookId') AS webhookId FROM jobs WHERE type = ?",
        )
        .pluck()
        .all(WEBHOOK_DELIVER_JOB_TYPE);
      expect(queuedJobs).toEqual([healthySiblingId]);

      const brokenSecretDelivery = db
        .prepare(
          'SELECT id, job_id, status, attempts, error_message FROM webhook_deliveries WHERE webhook_id = ?',
        )
        .get(brokenSecretHookId) as {
        id: string;
        job_id: string | null;
        status: string;
        attempts: number;
        error_message: string;
      };
      expect(brokenSecretDelivery).toMatchObject({
        job_id: null,
        status: 'failed',
        attempts: 0,
      });
      expect(brokenSecretDelivery.error_message).toContain(
        'Webhook signing secret is unreadable',
      );

      // Drain due jobs: only the healthy sibling sends a network request.
      await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        'https://1.1.1.1/healthy-sibling',
      );

      // Replaying or testing while the signing secret is still unreadable fails pre-enqueue / pre-send with 0 jobs and 0 network calls.
      fetchMock.mockClear();
      const failedReplay = await replayWebhookDelivery(
        brokenSecretHookId,
        brokenSecretDelivery.id,
      );
      expect(failedReplay.status).toBe('failed');
      expect(failedReplay.attempts).toBe(0);
      expect(failedReplay.error_message).toContain(
        'Webhook signing secret is unreadable',
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = ? AND json_extract(payload, '$.webhookId') = ?",
          )
          .pluck()
          .get(WEBHOOK_DELIVER_JOB_TYPE, brokenSecretHookId),
      ).toBe(0);

      const failedTest = await testWebhook(brokenSecretHookId);
      expect(failedTest).toEqual({
        ok: false,
        status: null,
        durationMs: 0,
        error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Healthy sibling remains completely unaffected on the shared origin.
      expect(
        getWebhooks().find((h) => h.id === healthySiblingId)?.last_error,
      ).toBeNull();

      // Once APP_SECRET is restored, replaying the stored delivery enqueues and succeeds.
      process.env.APP_SECRET = 'd'.repeat(32);
      const recoveredReplay = await replayWebhookDelivery(
        brokenSecretHookId,
        brokenSecretDelivery.id,
      );
      expect(recoveredReplay.status).toBe('delivered');
      expect(recoveredReplay.response_status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      deleteWebhook(brokenSecretHookId);
      deleteWebhook(brokenHeadersHookId);
      deleteWebhook(healthySiblingId);
    } finally {
      errorLog.mockRestore();
      if (originalSecret === undefined) {
        delete process.env.APP_SECRET;
      } else {
        process.env.APP_SECRET = originalSecret;
      }
    }
  });

  it('preserves the same delivery ID across retries and replays and guards settlement against stale attempts', async () => {
    const db = getDb();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hookId = await createWebhook(
        'Durable Guard Hook',
        WEBHOOK_URL,
        ['article.saved'],
        'guard-signing-secret',
      );

      // 1. Verify X-Feed-Me-Maybe-Delivery stays identical across initial 503, 429 retry, 200 success, and manual replay.
      const seenDeliveryHeaders: string[] = [];
      let callIndex = 0;
      fetchMock.mockImplementation(
        async (_input: string | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          seenDeliveryHeaders.push(
            headers.get('x-feed-me-maybe-delivery') || '',
          );
          callIndex += 1;
          if (callIndex === 1) {
            return new Response('Service Unavailable', { status: 503 });
          }
          if (callIndex === 2) {
            return new Response('Too Many Requests', {
              status: 429,
              headers: { 'Retry-After': '1' },
            });
          }
          return new Response('OK', { status: 200 });
        },
      );

      const baseNow = Date.now();
      const firstDispatch = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: baseNow,
        payload: {
          article: {
            id: 'stable-id-art',
            title: 'Stable Delivery ID',
            url: 'https://example.com/stable-id',
          },
        },
      });
      const stableDeliveryId = firstDispatch.deliveryIds[0]!;
      expect(seenDeliveryHeaders).toEqual([stableDeliveryId]);

      await runDueJobs({
        now: baseNow + 60_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(seenDeliveryHeaders).toEqual([stableDeliveryId, stableDeliveryId]);

      await runDueJobs({
        now: baseNow + 180_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(seenDeliveryHeaders).toEqual([
        stableDeliveryId,
        stableDeliveryId,
        stableDeliveryId,
      ]);

      const replayedStable = await replayWebhookDelivery(
        hookId,
        stableDeliveryId,
      );
      expect(replayedStable).toMatchObject({
        id: stableDeliveryId,
        status: 'delivered',
        attempts: 1,
        response_status: 200,
      });
      expect(seenDeliveryHeaders).toEqual([
        stableDeliveryId,
        stableDeliveryId,
        stableDeliveryId,
        stableDeliveryId,
      ]);

      // 2. Guard settlement by active attempt after lease expiry:
      // Stalled Attempt 1 finishes with 500 AFTER Attempt 2 already delivered 200.
      let resolveStalledAttempt1!: (res: Response) => void;
      let notifyAttempt1Started!: () => void;
      const attempt1Started = new Promise<void>((resolve) => {
        notifyAttempt1Started = resolve;
      });
      const leaseTestHeaderIds: string[] = [];
      let leaseCall = 0;
      fetchMock.mockImplementation(
        async (_input: string | URL, init?: RequestInit) => {
          leaseTestHeaderIds.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          leaseCall += 1;
          if (leaseCall === 1) {
            notifyAttempt1Started();
            return await new Promise<Response>((resolve) => {
              resolveStalledAttempt1 = resolve;
            });
          }
          return new Response('Delivered by Attempt 2', { status: 200 });
        },
      );

      const { enqueueWebhookEventsBatch } = await import('./webhooks');
      const leaseEnqueue = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: baseNow + 200_000,
          payload: {
            article: {
              id: 'lease-guard-art',
              title: 'Lease Guard Article',
              url: 'https://example.com/lease-guard',
            },
          },
        },
      ]);
      const leaseDeliveryId = leaseEnqueue.deliveryIds[0]!;
      const stalledRun = runDueJobs({
        now: baseNow + 200_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      await attempt1Started;

      // Expire Attempt 1's lease and run Attempt 2 while Attempt 1 is still pending in memory.
      const leaseExpiredNow =
        baseNow + 200_000 + WEBHOOK_DELIVER_LEASE_MS + 5_000;
      const leaseRecovery = recoverAbandonedJobs(leaseExpiredNow);
      expect(leaseRecovery.jobsRequeued).toBe(1);

      const afterLeaseRecovery = db
        .prepare(
          'SELECT id, job_id, status, attempts, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(leaseDeliveryId) as {
        id: string;
        job_id: string;
        status: string;
        attempts: number;
        next_retry_at: number;
      };
      expect(afterLeaseRecovery.status).toBe('retrying');

      // Claim and settle Attempt 2 directly via runWebhookJobAttempt while stalledRun is still awaiting Attempt 1.
      const { runWebhookJobAttempt } = await import('./feed/job-queue');
      const attempt2Disposition = await runWebhookJobAttempt(
        afterLeaseRecovery.job_id,
        afterLeaseRecovery.next_retry_at + 1_000,
      );
      expect(attempt2Disposition).toBe('completed');
      expect(leaseTestHeaderIds).toEqual([leaseDeliveryId, leaseDeliveryId]);

      // Clear any historical error logs before Attempt 1 settles late with HTTP 500.
      db.prepare('DELETE FROM app_error_logs').run();
      resolveStalledAttempt1(
        new Response('Late Upstream Failure', { status: 500 }),
      );
      await stalledRun;

      const settledAfterLateFailure = db
        .prepare(
          'SELECT status, attempts, response_status, error_message FROM webhook_deliveries WHERE id = ?',
        )
        .get(leaseDeliveryId);
      expect(settledAfterLateFailure).toEqual({
        status: 'delivered',
        attempts: 2,
        response_status: 200,
        error_message: '',
      });
      const jobAfterLateFailure = db
        .prepare(
          'SELECT status, attempts, error_message FROM jobs WHERE id = ?',
        )
        .get(afterLeaseRecovery.job_id);
      expect(jobAfterLateFailure).toEqual({
        status: 'completed',
        attempts: 2,
        error_message: '',
      });
      expect(
        db.prepare('SELECT COUNT(*) FROM app_error_logs').pluck().get(),
      ).toBe(0);

      // 3. Guard settlement on startup reclaim at identical synthetic timestamp:
      // Stalled Attempt 1 resolves 200 OK AFTER reclaimed Attempt 2 failed permanently with 400.
      let resolveLate200!: (res: Response) => void;
      let notifyReclaimAttempt1Started!: () => void;
      const reclaimAttempt1Started = new Promise<void>((resolve) => {
        notifyReclaimAttempt1Started = resolve;
      });
      let reclaimCall = 0;
      fetchMock.mockImplementation(async () => {
        reclaimCall += 1;
        if (reclaimCall === 1) {
          notifyReclaimAttempt1Started();
          return await new Promise<Response>((resolve) => {
            resolveLate200 = resolve;
          });
        }
        return new Response('Permanent Rejection', { status: 400 });
      });

      const reclaimTime = baseNow + 500_000;
      const reclaimEnqueue = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: reclaimTime,
          payload: {
            article: {
              id: 'reclaim-guard-art',
              title: 'Reclaim Guard Article',
              url: 'https://example.com/reclaim-guard',
            },
          },
        },
      ]);
      const reclaimDeliveryId = reclaimEnqueue.deliveryIds[0]!;
      const stalledReclaimRun = runDueJobs({
        now: reclaimTime,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      await reclaimAttempt1Started;

      // Reclaim at the exact same timestamp (refunds attempts 1 -> 0, then Attempt 2 claims attempts = 1, started_at = reclaimTime).
      expect(reclaimInterruptedProcessingJobs(reclaimTime).jobsRequeued).toBe(
        1,
      );
      const reclaimJobId = db
        .prepare('SELECT job_id FROM webhook_deliveries WHERE id = ?')
        .pluck()
        .get(reclaimDeliveryId) as string;
      expect(await runWebhookJobAttempt(reclaimJobId, reclaimTime)).toBe(
        'failed',
      );

      // Now let stale Attempt 1 resolve with 200 OK: it must NOT overwrite the failed settlement.
      resolveLate200(new Response('Stale Success', { status: 200 }));
      await stalledReclaimRun;

      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status FROM webhook_deliveries WHERE id = ?',
          )
          .get(reclaimDeliveryId),
      ).toEqual({
        status: 'failed',
        attempts: 1,
        response_status: 400,
      });
      expect(
        db
          .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
          .get(reclaimJobId),
      ).toEqual({
        status: 'failed',
        attempts: 1,
      });

      deleteWebhook(hookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('replays deliveries while an attempt is running and blocks replay while the webhook is disabled', async () => {
    const db = getDb();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hookId = await createWebhook(
        'Replay Running/Disabled Hook',
        WEBHOOK_URL,
        ['article.manual_save'],
      );

      // 1. Replay while an attempt is actively running ('processing')
      let resolveRunningAttempt!: (res: Response) => void;
      let notifyRunningStarted!: () => void;
      const runningStarted = new Promise<void>((resolve) => {
        notifyRunningStarted = resolve;
      });
      const runningDeliveryHeaders: string[] = [];
      let runningCall = 0;
      fetchMock.mockImplementation(
        async (_input: string | URL, init?: RequestInit) => {
          runningDeliveryHeaders.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          runningCall += 1;
          if (runningCall === 1) {
            notifyRunningStarted();
            return await new Promise<Response>((resolve) => {
              resolveRunningAttempt = resolve;
            });
          }
          return new Response('Replay Succeeded Immediately', { status: 200 });
        },
      );

      const { enqueueWebhookEventsBatch } = await import('./webhooks');
      const enqueuedRunning = enqueueWebhookEventsBatch([
        {
          type: 'article.manual_save',
          timestamp: 1700000100000,
          payload: {
            article: {
              id: 'running-art',
              title: 'In-Flight Replay Story',
              url: 'https://example.com/in-flight',
            },
          },
        },
      ]);
      const runningDeliveryId = enqueuedRunning.deliveryIds[0]!;
      const initialJobId = db
        .prepare('SELECT job_id FROM webhook_deliveries WHERE id = ?')
        .pluck()
        .get(runningDeliveryId) as string;

      const inFlightDispatch = runDueJobs({
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      await runningStarted;

      // Confirm Attempt 1 is currently 'processing'
      expect(
        db
          .prepare(
            'SELECT status, attempts FROM webhook_deliveries WHERE id = ?',
          )
          .get(runningDeliveryId),
      ).toEqual({ status: 'processing', attempts: 1 });

      // Trigger manual replay while Attempt 1 is still unresolved — must NOT deadlock on inFlightDispatch!
      const replayedWhileRunning = await replayWebhookDelivery(
        hookId,
        runningDeliveryId,
      );
      expect(replayedWhileRunning).toMatchObject({
        id: runningDeliveryId,
        status: 'delivered',
        attempts: 1,
        response_status: 200,
      });
      expect(runningDeliveryHeaders).toEqual([
        runningDeliveryId,
        runningDeliveryId,
      ]);

      // Superseded initial job is marked completed with supersededBy metadata
      const supersededInitialJob = db
        .prepare('SELECT status, result FROM jobs WHERE id = ?')
        .get(initialJobId) as { status: string; result: string };
      expect(supersededInitialJob.status).toBe('completed');
      expect(JSON.parse(supersededInitialJob.result)).toHaveProperty(
        'supersededBy',
      );

      // Now let the superseded first attempt resolve with 504: delivery and hook diagnostics stay clean
      db.prepare('DELETE FROM app_error_logs').run();
      resolveRunningAttempt(new Response('Gateway Timeout', { status: 504 }));
      await inFlightDispatch;

      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status, error_message FROM webhook_deliveries WHERE id = ?',
          )
          .get(runningDeliveryId),
      ).toEqual({
        status: 'delivered',
        attempts: 1,
        response_status: 200,
        error_message: '',
      });
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();

      // 2. A disabled webhook cannot manually replay a failed delivery.
      fetchMock.mockResolvedValueOnce(
        new Response('Bad Request', { status: 400 }),
      );
      const initialFailed = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700000200000,
        payload: {
          article: {
            id: 'disabled-replay-art',
            title: 'Disabled Replay Story',
            url: 'https://example.com/disabled-replay',
          },
        },
      });
      const disabledDeliveryId = initialFailed.deliveryIds[0]!;

      await updateWebhook(hookId, { enabled: false });
      expect(getWebhooks().find((h) => h.id === hookId)?.enabled).toBe(0);

      // Ordinary event dispatch skips the disabled webhook
      fetchMock.mockClear();
      const skippedWhileDisabled = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700000250000,
        payload: {
          article: {
            id: 'skipped-art',
            title: 'Skipped While Disabled',
            url: 'https://example.com/skipped',
          },
        },
      });
      expect(skippedWhileDisabled.queued).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      await expect(
        replayWebhookDelivery(hookId, disabledDeliveryId),
      ).rejects.toThrow(/webhook is disabled/i);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            'SELECT status, attempts FROM webhook_deliveries WHERE id = ?',
          )
          .get(disabledDeliveryId),
      ).toEqual({ status: 'failed', attempts: 1 });

      await updateWebhook(hookId, { enabled: true });
      fetchMock.mockResolvedValueOnce(
        new Response('Accepted After Enabling', { status: 200 }),
      );
      const replayedAfterEnable = await replayWebhookDelivery(
        hookId,
        disabledDeliveryId,
      );
      expect(replayedAfterEnable).toMatchObject({
        id: disabledDeliveryId,
        status: 'delivered',
        response_status: 200,
      });

      // 3. Disabling a webhook while a non-replay retry is queued pauses the retry
      // in a pending state without sending an extra HTTP attempt or inflating attempts.
      await updateWebhook(hookId, { enabled: true });
      fetchMock.mockResolvedValueOnce(
        new Response('Upstream Retry Needed', { status: 503 }),
      );
      const retryingDispatch = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700000300000,
        payload: {
          article: {
            id: 'disabled-mid-retry-art',
            title: 'Disabled Mid Retry Story',
            url: 'https://example.com/disabled-mid-retry',
          },
        },
      });
      const midRetryDeliveryId = retryingDispatch.deliveryIds[0]!;
      const midRetryBeforeDisable = db
        .prepare(
          'SELECT status, attempts, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(midRetryDeliveryId) as {
        status: string;
        attempts: number;
        next_retry_at: number;
      };
      expect(midRetryBeforeDisable).toMatchObject({
        status: 'retrying',
        attempts: 1,
      });

      await updateWebhook(hookId, { enabled: false });
      fetchMock.mockClear();
      await runDueJobs({
        now: midRetryBeforeDisable.next_retry_at + 1_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            'SELECT status, attempts, error_message, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(midRetryDeliveryId),
      ).toEqual({
        status: 'retrying',
        attempts: 1,
        error_message: 'HTTP 503: Request failed',
        next_retry_at: null,
      });

      await expect(
        replayWebhookDelivery(hookId, midRetryDeliveryId),
      ).rejects.toThrow(/webhook is disabled/i);
      expect(fetchMock).not.toHaveBeenCalled();
      await updateWebhook(hookId, { enabled: true });
      fetchMock.mockResolvedValueOnce(
        new Response('Delivered After Enabling', { status: 200 }),
      );
      const recoveredMidRetry = await replayWebhookDelivery(
        hookId,
        midRetryDeliveryId,
      );
      expect(recoveredMidRetry).toMatchObject({
        id: midRetryDeliveryId,
        status: 'delivered',
        attempts: 1,
        response_status: 200,
      });

      // 4. Replaying an older delivery after a newer 200 test ping reflects the
      // replay's failure and recovery in last_error / last_failure without leaking
      // to a sibling hook on the same origin.
      const siblingHookId = await createWebhook(
        'Same Origin Healthy Sibling',
        `${WEBHOOK_URL}/sibling`,
        ['article.manual_save'],
      );
      await updateWebhook(hookId, { enabled: true });

      fetchMock.mockResolvedValueOnce(
        new Response('Initial Failure', { status: 500 }),
      );
      const olderDispatch = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700000400000,
        payload: {
          article: {
            id: 'older-replay-diag-art',
            title: 'Older Replay Diagnostic Story',
            url: 'https://example.com/older-replay-diag',
          },
        },
      });
      const olderDeliveryId = olderDispatch.deliveryIds[0]!;

      // Newer test ping succeeds, clearing last_error while olderDeliveryId remains earlier in created_at order.
      fetchMock.mockResolvedValueOnce(new Response('Pong', { status: 200 }));
      expect((await testWebhook(hookId)).ok).toBe(true);
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();

      // Replaying the older delivery fails permanently (400): last_error must surface this replay failure!
      fetchMock.mockResolvedValueOnce(
        new Response('Bad Payload', {
          status: 400,
          statusText: 'Bad Request',
        }),
      );
      const failedOlderReplay = await replayWebhookDelivery(
        hookId,
        olderDeliveryId,
      );
      expect(failedOlderReplay).toMatchObject({
        id: olderDeliveryId,
        status: 'failed',
        response_status: 400,
      });
      const afterFailedOlderReplay = getWebhooks();
      expect(afterFailedOlderReplay.find((h) => h.id === hookId)).toMatchObject(
        {
          last_error: 'HTTP 400: Bad Request',
          last_failure: {
            message: 'HTTP 400: Bad Request',
            event: 'article.manual_save',
          },
        },
      );
      expect(
        afterFailedOlderReplay.find((h) => h.id === siblingHookId)?.last_error,
      ).toBeNull();

      // Replaying the older delivery again with 200 clears last_error cleanly.
      fetchMock.mockResolvedValueOnce(new Response('Fixed', { status: 200 }));
      const recoveredOlderReplay = await replayWebhookDelivery(
        hookId,
        olderDeliveryId,
      );
      expect(recoveredOlderReplay.status).toBe('delivered');
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();

      deleteWebhook(siblingHookId);
      deleteWebhook(hookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('preserves #196 Retry-After deadlines (including >1h delays, decimals, and HTTP-dates) and recovers interrupted retries across restarts', async () => {
    const db = getDb();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hookId = await createWebhook(
        'Restart & Retry-After Hook',
        WEBHOOK_URL,
        ['article.saved'],
        'restart-retry-secret',
      );

      // 1. Multi-hour Retry-After (7200s = 2h) must NOT be clamped to the 1h AI cooldown cap,
      // must survive startup recovery while queued, and must refund Attempt 2 if interrupted mid-retry.
      let notifyAttempt2Started!: () => void;
      const attempt2Started = new Promise<void>((resolve) => {
        notifyAttempt2Started = resolve;
      });
      let releaseInterruptedAttempt2!: (res: Response) => void;
      const seenDeliveryHeaders: string[] = [];
      let callCount = 0;

      fetchMock.mockImplementation(
        async (_input: string | URL, init?: RequestInit) => {
          seenDeliveryHeaders.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          callCount += 1;
          if (callCount === 1) {
            return new Response('Rate Limited', {
              status: 429,
              headers: { 'Retry-After': '7200' },
            });
          }
          if (callCount === 2) {
            notifyAttempt2Started();
            return await new Promise<Response>((resolve) => {
              releaseInterruptedAttempt2 = resolve;
            });
          }
          return new Response('Delivered After Restart', { status: 200 });
        },
      );

      const beforeDispatch = Date.now();
      const dispatched = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: beforeDispatch,
        payload: {
          article: {
            id: 'multi-hour-retry-art',
            title: 'Two Hour Retry-After Story',
            url: 'https://example.com/two-hour-retry',
          },
        },
      });
      const deliveryId = dispatched.deliveryIds[0]!;
      const twoHoursMs = 7_200 * 1_000;

      const after429 = db
        .prepare(
          'SELECT job_id, status, attempts, response_status, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(deliveryId) as {
        job_id: string;
        status: string;
        attempts: number;
        response_status: number;
        next_retry_at: number;
      };
      expect(after429).toMatchObject({
        status: 'retrying',
        attempts: 1,
        response_status: 429,
      });
      // Full 2-hour Retry-After preserved (well above 1-hour AI cooldown cap)
      expect(after429.next_retry_at).toBeGreaterThanOrEqual(
        beforeDispatch + twoHoursMs - 1_000,
      );

      // Process restarts at +30m while the 2-hour retry is queued: scheduled_at / next_retry_at stay intact.
      expect(
        reclaimInterruptedProcessingJobs(beforeDispatch + 30 * 60_000)
          .jobsRequeued,
      ).toBe(0);
      await runDueJobs({
        now: beforeDispatch + 65 * 60_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(callCount).toBe(1);

      // At +2h + 5s, Attempt 2 starts and is interrupted mid-flight by a process restart.
      const attempt2StartNow = after429.next_retry_at + 5_000;
      const inFlightAttempt2 = runDueJobs({
        now: attempt2StartNow,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      await attempt2Started;

      expect(
        db
          .prepare(
            'SELECT status, attempts FROM webhook_deliveries WHERE id = ?',
          )
          .get(deliveryId),
      ).toEqual({ status: 'processing', attempts: 2 });

      const restartAt = attempt2StartNow + 2_000;
      expect(reclaimInterruptedProcessingJobs(restartAt).jobsRequeued).toBe(1);

      const refundedAfterRestart = db
        .prepare(
          'SELECT status, attempts, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(deliveryId) as {
        status: string;
        attempts: number;
        next_retry_at: number;
      };
      expect(refundedAfterRestart).toMatchObject({
        status: 'retrying',
        attempts: 1,
      });
      expect(
        db
          .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
          .get(after429.job_id),
      ).toEqual({
        status: 'queued',
        attempts: 1,
      });

      // Stale pre-restart Attempt 2 failure settles late and is ignored; post-restart worker delivers Attempt 2 cleanly.
      releaseInterruptedAttempt2(
        new Response('Connection Reset', { status: 502 }),
      );
      await inFlightAttempt2;

      await runDueJobs({
        now: refundedAfterRestart.next_retry_at + 1_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });

      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status, error_message, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(deliveryId),
      ).toEqual({
        status: 'delivered',
        attempts: 2,
        response_status: 200,
        error_message: '',
        next_retry_at: null,
      });
      expect(seenDeliveryHeaders).toEqual([deliveryId, deliveryId, deliveryId]);

      // 2. Verify decimal delay-seconds ('45.5' > 30s attempt-1 backoff floor) and future HTTP-date Retry-After headers.
      const httpDateTarget = new Date(Date.now() + 90_000);
      fetchMock
        .mockResolvedValueOnce(
          new Response('Slow Down Decimal', {
            status: 429,
            headers: { 'Retry-After': '45.5' },
          }),
        )
        .mockResolvedValueOnce(
          new Response('Slow Down HTTP-Date', {
            status: 503,
            headers: { 'Retry-After': httpDateTarget.toUTCString() },
          }),
        );

      const decimalStart = Date.now();
      const decimalDispatch = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: decimalStart,
        payload: {
          article: {
            id: 'decimal-retry-art',
            title: 'Decimal Retry Story',
            url: 'https://example.com/decimal-retry',
          },
        },
      });
      const decimalRetryAt = db
        .prepare('SELECT next_retry_at FROM webhook_deliveries WHERE id = ?')
        .pluck()
        .get(decimalDispatch.deliveryIds[0]!) as number;
      expect(decimalRetryAt).toBeGreaterThanOrEqual(decimalStart + 45_400);
      expect(decimalRetryAt).toBeLessThan(decimalStart + 48_000);

      const dateDispatch = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: Date.now(),
        payload: {
          article: {
            id: 'date-retry-art',
            title: 'HTTP Date Retry Story',
            url: 'https://example.com/date-retry',
          },
        },
      });
      const dateRetryAt = db
        .prepare('SELECT next_retry_at FROM webhook_deliveries WHERE id = ?')
        .pluck()
        .get(dateDispatch.deliveryIds[0]!) as number;
      const truncatedTargetMs =
        Math.floor(httpDateTarget.getTime() / 1_000) * 1_000;
      expect(dateRetryAt).toBeGreaterThanOrEqual(truncatedTargetMs);
      expect(dateRetryAt).toBeLessThanOrEqual(truncatedTargetMs + 2_000);

      deleteWebhook(hookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('deduplicates webhook events by idempotencyKey and avoids duplicate producer events on repeated interactions', async () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('idem-feed', 'https://example.com/idem.xml', 'Idem Feed', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, read, saved, thumbs_up, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?)',
    ).run(
      'idem-art-1',
      'idem-feed',
      'https://example.com/idem-1',
      'Idempotent Story 1',
      now,
      now,
      now,
    );

    const hookA = await createWebhook('Idem Hook A', `${WEBHOOK_URL}/a`, [
      'article.ingested',
      'article.read',
      'article.saved',
      'article.thumbs_up',
      'article.manual_save',
    ]);
    const hookB = await createWebhook('Idem Hook B', `${WEBHOOK_URL}/b`, [
      'article.ingested',
    ]);

    // 1. Direct idempotencyKey deduplication across multiple subscribed webhooks
    const firstIngest = await dispatchWebhookEvent({
      type: 'article.ingested',
      idempotencyKey: 'article.ingested:idem-art-1',
      timestamp: now,
      payload: {
        article: {
          id: 'idem-art-1',
          title: 'Idempotent Story 1',
          url: 'https://example.com/idem-1',
        },
      },
    });
    expect(firstIngest.queued).toBe(2);
    expect(firstIngest.deliveryIds).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const duplicateIngest = await dispatchWebhookEvent({
      type: 'article.ingested',
      idempotencyKey: 'article.ingested:idem-art-1',
      timestamp: now + 1_000,
      payload: {
        article: {
          id: 'idem-art-1',
          title: 'Idempotent Story 1',
          url: 'https://example.com/idem-1',
        },
      },
    });
    expect(duplicateIngest.queued).toBe(0);
    expect(duplicateIngest.deliveryIds).toEqual(firstIngest.deliveryIds);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 2. Producer transition idempotency:
    // - explicit 'read' followed by 'open' emits article.read only once
    // - 'thumbs_up' followed by 'boost' emits article.thumbs_up only once
    // - applyArticleState 'save' replayed with same key or repeated on already-saved article emits article.saved only once
    fetchMock.mockClear();
    recordInteraction('idem-art-1', 'read');
    await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    recordInteraction('idem-art-1', 'open');
    await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    recordInteraction('idem-art-1', 'thumbs_up');
    await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    recordInteraction('idem-art-1', 'boost');
    await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const { applyArticleState } = await import('./article-state');
    applyArticleState({
      articleIds: ['idem-art-1'],
      action: 'save',
      idempotencyKey: 'state-save-idem-1',
    });
    await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Replay same idempotencyKey + repeat save action with a new key on already-saved article
    applyArticleState({
      articleIds: ['idem-art-1'],
      action: 'save',
      idempotencyKey: 'state-save-idem-1',
    });
    applyArticleState({
      articleIds: ['idem-art-1'],
      action: 'save',
      idempotencyKey: 'state-save-idem-2',
    });
    await runDueJobs({ types: [WEBHOOK_DELIVER_JOB_TYPE] });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Explicit manual external save (no idempotencyKey) still dispatches on each intentional click
    await dispatchManualArticleSave('idem-art-1');
    await dispatchManualArticleSave('idem-art-1');
    expect(fetchMock).toHaveBeenCalledTimes(5);

    deleteWebhook(hookA);
    deleteWebhook(hookB);
  });

  it('recovers interrupted initial deliveries, interrupted retries, and scheduled Retry-After retries across poller restart', async () => {
    const db = getDb();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { enqueueWebhookEventsBatch } = await import('./webhooks');
    const { getNextQueuedJobAt } = await import('./feed/job-queue');
    const { pollFeeds, startPolling, stopPolling } = await import('./poller');

    try {
      stopPolling();
      const hookId = await createWebhook('Restart Recovery Hook', WEBHOOK_URL, [
        'article.saved',
      ]);

      const baseNow = Date.now();
      vi.useFakeTimers();
      vi.setSystemTime(baseNow);

      // 1. Enqueue a delivery that fails Attempt 1 with HTTP 429 + 2-hour Retry-After,
      //    then simulate a server crash while Attempt 2 was mid-flight ('processing', attempts = 2).
      fetchMock.mockResolvedValueOnce(
        new Response('Rate Limited', {
          status: 429,
          headers: { 'Retry-After': '7200' },
        }),
      );
      const retryDispatch = await dispatchWebhookEvent({
        type: 'article.saved',
        idempotencyKey: 'article.saved:restart-retry-art',
        timestamp: baseNow,
        payload: {
          article: {
            id: 'restart-retry-art',
            title: 'Interrupted Retry Story',
            url: 'https://example.com/restart-retry',
          },
        },
      });
      const retryDeliveryId = retryDispatch.deliveryIds[0]!;
      const retryRowBeforeCrash = db
        .prepare(
          'SELECT job_id, next_retry_at, response_status, error_message FROM webhook_deliveries WHERE id = ?',
        )
        .get(retryDeliveryId) as {
        job_id: string;
        next_retry_at: number;
        response_status: number;
        error_message: string;
      };
      expect(retryRowBeforeCrash.response_status).toBe(429);
      expect(retryRowBeforeCrash.error_message).toContain('HTTP 429');
      expect(retryRowBeforeCrash.next_retry_at).toBe(baseNow + 7_200_000);

      // Simulate Attempt 2 having been claimed right before an unclean shutdown
      db.prepare(
        `UPDATE jobs
         SET status = 'processing', attempts = 2, started_at = ?
         WHERE id = ?`,
      ).run(baseNow + 500, retryRowBeforeCrash.job_id);
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'processing', attempts = 2, updated_at = ?
         WHERE id = ?`,
      ).run(baseNow + 500, retryDeliveryId);

      // 2. Enqueue an initial delivery interrupted mid-flight ('processing', attempts = 1)
      const interruptedInitial = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          idempotencyKey: 'article.saved:restart-initial-art',
          timestamp: baseNow + 1_000,
          payload: {
            article: {
              id: 'restart-initial-art',
              title: 'Interrupted Initial Story',
              url: 'https://example.com/restart-initial',
            },
          },
        },
      ]);
      const interruptedInitialId = interruptedInitial.deliveryIds[0]!;
      const interruptedInitialJobId = db
        .prepare('SELECT job_id FROM webhook_deliveries WHERE id = ?')
        .pluck()
        .get(interruptedInitialId) as string;
      db.prepare(
        `UPDATE jobs
         SET status = 'processing', attempts = 1, started_at = ?
         WHERE id = ?`,
      ).run(baseNow + 1_000, interruptedInitialJobId);
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'processing', attempts = 1, updated_at = ?
         WHERE id = ?`,
      ).run(baseNow + 1_000, interruptedInitialId);

      // 3. Enqueue an unclaimed queued delivery right before shutdown
      const unclaimedQueued = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          idempotencyKey: 'article.saved:restart-queued-art',
          timestamp: baseNow + 1_500,
          payload: {
            article: {
              id: 'restart-queued-art',
              title: 'Unclaimed Queued Story',
              url: 'https://example.com/restart-queued',
            },
          },
        },
      ]);
      const unclaimedQueuedId = unclaimedQueued.deliveryIds[0]!;

      // 4. Simulate server restart via startPolling():
      //    startPolling() synchronously reclaims interrupted processing jobs and schedules pollFeeds().
      const postRestartDeliveredIds: string[] = [];
      fetchMock.mockImplementation(
        async (_input: string | URL, init?: RequestInit) => {
          postRestartDeliveredIds.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          return new Response('Delivered After Restart', { status: 200 });
        },
      );

      const restartNow = baseNow + 5_000;
      vi.setSystemTime(restartNow);
      startPolling();
      // Stop background timers immediately after startup reclaim so we can inspect
      // the reclaimed DB state deterministically and then drive pollFeeds() directly.
      stopPolling();

      // Verify interrupted Attempt 2 preserved its prior HTTP 429 error & uncapped 2-hour Retry-After!
      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status, error_message, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(retryDeliveryId),
      ).toEqual({
        status: 'retrying',
        attempts: 1,
        response_status: 429,
        error_message: retryRowBeforeCrash.error_message,
        next_retry_at: baseNow + 7_200_000,
      });

      // Verify interrupted Attempt 1 was refunded to attempts = 0 and kept queued without retry metadata
      expect(
        db
          .prepare(
            'SELECT status, attempts, error_message, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(interruptedInitialId),
      ).toEqual({
        status: 'queued',
        attempts: 0,
        error_message: '',
        next_retry_at: null,
      });

      // Drive post-restart worker cycle: delivers both due initial deliveries on Attempt 1,
      // while keeping the 2-hour Retry-After delivery held until its Retry-After window expires.
      await pollFeeds();
      expect(postRestartDeliveredIds.sort()).toEqual(
        [interruptedInitialId, unclaimedQueuedId].sort(),
      );
      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status FROM webhook_deliveries WHERE id = ?',
          )
          .get(interruptedInitialId),
      ).toEqual({ status: 'delivered', attempts: 1, response_status: 200 });
      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status FROM webhook_deliveries WHERE id = ?',
          )
          .get(unclaimedQueuedId),
      ).toEqual({ status: 'delivered', attempts: 1, response_status: 200 });

      // Scheduler reports the exact uncapped 2-hour Retry-After wake-up timestamp
      expect(getNextQueuedJobAt(restartNow)).toBe(baseNow + 7_200_000);

      // Advance past the 2-hour Retry-After window and run pollFeeds(): retry settles as delivered (attempts = 2)!
      vi.setSystemTime(baseNow + 7_200_000 + 1_000);
      await pollFeeds();
      expect(postRestartDeliveredIds).toContain(retryDeliveryId);
      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status, error_message, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(retryDeliveryId),
      ).toEqual({
        status: 'delivered',
        attempts: 2,
        response_status: 200,
        error_message: '',
        next_retry_at: null,
      });
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();

      deleteWebhook(hookId);
    } finally {
      stopPolling();
      vi.useRealTimers();
      errorLog.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('pauses during HTTP 503 backoff and in-flight disable without failing, and re-enables without duplicate requests', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = getDb();
    try {
      const hookId = await createWebhook('Pause Resume Hook', WEBHOOK_URL, [
        'article.saved',
      ]);

      const sentDeliveryIds: string[] = [];
      fetchMock.mockImplementationOnce(
        async (_input: string | URL, init?: RequestInit) => {
          sentDeliveryIds.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          return new Response('Temporary Downtime', { status: 503 });
        },
      );

      const firstDispatch = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: 1700010000000,
        payload: {
          article: {
            id: 'pause-503-art',
            title: 'Pause 503 Story',
            url: 'https://example.com/pause-503',
          },
        },
      });
      const deliveryId = firstDispatch.deliveryIds[0]!;
      expect(firstDispatch).toMatchObject({
        queued: 1,
        delivered: 0,
        retrying: 1,
        failed: 0,
        lastStatus: 503,
      });

      // Pause while in HTTP 503 backoff
      await updateWebhook(hookId, { enabled: false });
      const pausedHook = getWebhooks().find((h) => h.id === hookId)!;
      expect(pausedHook.paused_deliveries_count).toBe(1);
      expect(
        db
          .prepare(
            'SELECT status, attempts, job_id, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(deliveryId),
      ).toEqual({
        status: 'retrying',
        attempts: 1,
        job_id: null,
        next_retry_at: null,
      });

      // Re-enable once upstream recovers: delivers once without duplicate requests
      fetchMock.mockImplementationOnce(
        async (_input: string | URL, init?: RequestInit) => {
          sentDeliveryIds.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          return new Response('OK', { status: 200 });
        },
      );
      await updateWebhook(hookId, { enabled: true });

      expect(sentDeliveryIds).toEqual([deliveryId, deliveryId]);
      expect(
        db
          .prepare(
            'SELECT status, attempts, response_status, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(deliveryId),
      ).toEqual({
        status: 'delivered',
        attempts: 2,
        response_status: 200,
        next_retry_at: null,
      });

      // Also verify an in-flight delivery encountering a disabled DB state stays pending
      let releaseInFlight!: (res: Response) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseInFlight = resolve;
          }),
      );
      const { enqueueWebhookEventsBatch } = await import('./webhooks');
      const inFlightEnqueued = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: 1700010005000,
          payload: {
            article: {
              id: 'inflight-disable-art',
              title: 'Inflight Disable Story',
              url: 'https://example.com/inflight-disable',
            },
          },
        },
      ]);
      const inFlightId = inFlightEnqueued.deliveryIds[0]!;
      const runPromise = runDueJobs({
        maxJobs: 4,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      await new Promise((r) => setTimeout(r, 15));
      db.prepare('UPDATE webhooks SET enabled = 0 WHERE id = ?').run(hookId);
      releaseInFlight(new Response('Maintenance', { status: 503 }));
      await runPromise;

      expect(
        db
          .prepare(
            'SELECT status, attempts, job_id, completed_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(inFlightId),
      ).toEqual({
        status: 'retrying',
        attempts: 1,
        job_id: null,
        completed_at: null,
      });

      fetchMock.mockResolvedValueOnce(
        new Response('Recovered', { status: 200 }),
      );
      await updateWebhook(hookId, { enabled: true });
      expect(
        db
          .prepare(
            'SELECT status, attempts FROM webhook_deliveries WHERE id = ?',
          )
          .get(inFlightId),
      ).toEqual({
        status: 'delivered',
        attempts: 2,
      });

      deleteWebhook(hookId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('requeues and delivers all 16 unreadable-credential failures after restoring APP_SECRET and running startPolling()', async () => {
    const originalSecret = process.env.APP_SECRET;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = getDb();
    const { pollFeeds, startPolling, stopPolling } =
      await import('#lib/server/poller.ts');

    let hookId = '';
    try {
      stopPolling();
      process.env.APP_SECRET = 'a'.repeat(32);
      const tokenHeader = `${'Tok'}${'en'} restore-16-key`;
      hookId = await createWebhook(
        'Restore 16 Hook',
        WEBHOOK_URL,
        ['article.saved'],
        'restore-16-signing-secret',
        { preset: 'readwise', headers: { Authorization: tokenHeader } },
      );

      // Mismatch APP_SECRET as happens before restoring APP_SECRET after DB restore
      process.env.APP_SECRET = 'b'.repeat(32);
      const createdIds: string[] = [];
      for (let i = 1; i <= 16; i += 1) {
        const res = await dispatchWebhookEvent({
          type: 'article.saved',
          timestamp: 1700020000000 + i * 1000,
          payload: {
            article: {
              id: `restore-art-${i}`,
              title: `Restore Story ${i}`,
              url: `https://example.com/restore-${i}`,
            },
          },
        });
        expect(res.queued).toBe(0);
        expect(res.failed).toBe(1);
        createdIds.push(res.deliveryIds[0]!);
      }

      expect(createdIds).toHaveLength(16);
      // getWebhooks() caps recent UI deliveries at 15, while 16 blocked rows exist in SQLite
      expect(
        getWebhooks().find((h) => h.id === hookId)?.deliveries,
      ).toHaveLength(15);

      // Restore original APP_SECRET and run startup recovery via startPolling() + pollFeeds()
      process.env.APP_SECRET = 'a'.repeat(32);
      const deliveredOrder: string[] = [];
      fetchMock.mockImplementation(
        async (_input: string | URL, init?: RequestInit) => {
          deliveredOrder.push(
            new Headers(init?.headers).get('x-feed-me-maybe-delivery') || '',
          );
          return new Response('OK', { status: 200 });
        },
      );

      startPolling();
      stopPolling();

      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND status = 'queued'",
          )
          .pluck()
          .get(hookId),
      ).toBe(16);

      await pollFeeds();

      expect(deliveredOrder).toEqual(createdIds);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND status = 'delivered'",
          )
          .pluck()
          .get(hookId),
      ).toBe(16);
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();
    } finally {
      stopPolling();
      process.env.APP_SECRET = originalSecret;
      if (hookId) deleteWebhook(hookId);
      errorLog.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('triggers immediate retries on URL/preset/secret/header updates while keeping Retry-After on unchanged hosts, retains last_error while failed deliveries remain, retries all failed, and merges headers in place', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalSecret = process.env.APP_SECRET;
    const db = getDb();
    const { getNextQueuedJobAt } =
      await import('#lib/server/feed/job-queue.ts');
    const { retryFailedWebhookDeliveries, WebhookValidationError } =
      await import('./webhooks');

    let hookId = '';
    try {
      const initialAuth = `${'Tok'}${'en'} rdw-initial`;
      hookId = await createWebhook(
        'Header Merge & Rate Limit Hook',
        'https://1.1.1.1/api/v3/save/',
        ['article.manual_save'],
        'sig-v1',
        {
          preset: 'readwise',
          headers: {
            Authorization: initialAuth,
            'CF-Access-Client-Secret': 'cf-secret-1',
            'X-Source-Instance': 'home-lab',
          },
        },
      );

      // Verify getWebhooks() exposes custom header names without values
      const initialPublic = getWebhooks().find((h) => h.id === hookId)!;
      expect(initialPublic).toMatchObject({
        has_headers: 1,
        header_count: 3,
        has_auth_header: true,
        custom_header_names: ['CF-Access-Client-Secret', 'X-Source-Instance'],
      });
      expect(JSON.stringify(initialPublic)).not.toContain('rdw-initial');
      expect(JSON.stringify(initialPublic)).not.toContain('cf-secret-1');

      // Rotate preset Authorization token -> preserves custom headers
      const rotatedAuth = `${'Tok'}${'en'} rdw-rotated`;
      await updateWebhook(hookId, {
        headers: { Authorization: rotatedAuth },
      });

      // Add custom header + remove X-Source-Instance -> preserves rotated Authorization + CF-Access-Client-Secret
      await updateWebhook(hookId, {
        headers: {
          'X-Env': 'production',
          'x-source-instance': null,
        },
      });

      let capturedHeaders: Headers | null = null;
      fetchMock.mockImplementationOnce(
        async (_input: string | URL, init?: RequestInit) => {
          capturedHeaders = new Headers(init?.headers);
          return new Response('Saved', { status: 200 });
        },
      );
      await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700030000000,
        payload: {
          article: {
            id: 'merged-hdr-art',
            title: 'Merged Header Story',
            url: 'https://example.com/merged-hdr',
          },
        },
      });
      expect(capturedHeaders!.get('authorization')).toBe(rotatedAuth);
      expect(capturedHeaders!.get('cf-access-client-secret')).toBe(
        'cf-secret-1',
      );
      expect(capturedHeaders!.get('x-env')).toBe('production');
      expect(capturedHeaders!.get('x-source-instance')).toBeNull();

      // Unreadable stored headers reject partial merge unless replaceHeaders: true or headers: null
      process.env.APP_SECRET = 'c'.repeat(32);
      await expect(
        updateWebhook(hookId, { headers: { 'X-Partial': 'nope' } }),
      ).rejects.toThrow(WebhookValidationError);
      process.env.APP_SECRET = originalSecret;

      // Retry-After on unchanged host is preserved across secret/header updates,
      // while changing host triggers immediate retry!
      const baseNow = Date.now() + 10_000;
      vi.useFakeTimers();
      vi.setSystemTime(baseNow);

      fetchMock.mockResolvedValueOnce(
        new Response('Rate Limited', {
          status: 429,
          headers: { 'Retry-After': '120' },
        }),
      );
      const rateLimited = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: baseNow,
        payload: {
          article: {
            id: 'rl-art',
            title: 'Rate Limited Story',
            url: 'https://example.com/rl',
          },
        },
      });
      const rlId = rateLimited.deliveryIds[0]!;
      expect(getNextQueuedJobAt(baseNow)).toBe(baseNow + 120_000);

      // Updating signing secret on SAME host keeps the 120s Retry-After window
      fetchMock.mockClear();
      await updateWebhook(hookId, { secret: 'sig-v2' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getNextQueuedJobAt(baseNow)).toBe(baseNow + 120_000);

      // Changing target host clears Retry-After and retries immediately!
      fetchMock.mockResolvedValueOnce(
        new Response('OK on new host', { status: 200 }),
      );
      await updateWebhook(hookId, { url: 'https://8.8.8.8/api/v3/save/' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            'SELECT status, attempts FROM webhook_deliveries WHERE id = ?',
          )
          .get(rlId),
      ).toEqual({ status: 'delivered', attempts: 2 });
      vi.useRealTimers();

      // Retaining last_error while failed deliveries remain (even after a 200 test ping) + retryFailedWebhookDeliveries
      fetchMock.mockResolvedValueOnce(
        new Response('Unauthorized', {
          status: 401,
          statusText: 'Unauthorized',
        }),
      );
      const permFail = await dispatchWebhookEvent({
        type: 'article.manual_save',
        timestamp: 1700050000000,
        payload: {
          article: {
            id: 'perm-fail-art',
            title: 'Perm Fail Story',
            url: 'https://example.com/perm-fail',
          },
        },
      });
      expect(permFail).toMatchObject({
        queued: 1,
        delivered: 0,
        retrying: 0,
        failed: 1,
        lastStatus: 401,
      });

      // 200 test ping does NOT wipe last_error while permFail remains failed
      fetchMock.mockResolvedValueOnce(new Response('Pong', { status: 200 }));
      expect((await testWebhook(hookId)).ok).toBe(true);
      const afterPing = getWebhooks().find((h) => h.id === hookId)!;
      expect(afterPing.retryable_failed_count).toBe(1);
      expect(afterPing.last_error).toBe('HTTP 401: Unauthorized');

      await updateWebhook(hookId, { enabled: false });
      fetchMock.mockClear();
      const disabledBatchResult = await retryFailedWebhookDeliveries(hookId);
      expect(disabledBatchResult).toEqual({
        ok: false,
        retried: 0,
        delivered: 0,
        retrying: 0,
        failed: 1,
        error:
          'Webhook is disabled. Enable it before retrying failed deliveries.',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      await updateWebhook(hookId, { enabled: true });

      // Retry all failed items succeeds and clears last_error
      fetchMock.mockResolvedValueOnce(
        new Response('Accepted', { status: 200 }),
      );
      const batchResult = await retryFailedWebhookDeliveries(hookId);
      expect(batchResult).toEqual({
        ok: true,
        retried: 1,
        delivered: 1,
        retrying: 0,
        failed: 0,
        error: null,
      });
      expect(getWebhooks().find((h) => h.id === hookId)?.last_error).toBeNull();
    } finally {
      vi.useRealTimers();
      process.env.APP_SECRET = originalSecret;
      if (hookId) deleteWebhook(hookId);
      errorLog.mockRestore();
    }
  });

  it('enqueues and dispatches webhook batches in one transaction with pre-assigned job_id, monotonic updated_at, deduplication, and unreadable-credential caching', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pollerMod = await import('./poller');
    const credentialsMod = await import('./webhook-credentials');
    const wakeSpy = vi.spyOn(pollerMod, 'wakePoller');
    const credSpy = vi.spyOn(credentialsMod, 'getUnreadableCredentialError');

    try {
      const hookA = await createWebhook(
        'Hook A',
        WEBHOOK_URL,
        ['article.read', 'article.saved'],
        'secret-a',
      );
      const _hookB = await createWebhook(
        'Hook B',
        'https://8.8.8.8/hook-b',
        ['article.read'],
        'secret-b',
      );
      const hookBroken = await createWebhook(
        'Hook Broken',
        'https://8.8.4.4/hook-broken',
        ['article.read'],
      );
      const db = getDb();
      db.prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(
        'v1:corrupted:ciphertext',
        hookBroken,
      );

      wakeSpy.mockClear();
      credSpy.mockClear();

      const preparedQueries: string[] = [];
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        preparedQueries.push(sql);
        return origPrepare(sql);
      }) as typeof db.prepare);

      const batchEvents = [
        {
          type: 'article.read' as const,
          timestamp: 1_700_100_000_001,
          idempotencyKey: 'op-batch:article.read:art-1',
          payload: {
            article: {
              id: 'art-1',
              title: 'Story 1',
              url: 'https://example.com/1',
            },
          },
        },
        {
          type: 'article.read' as const,
          timestamp: 1_700_100_000_002,
          idempotencyKey: 'op-batch:article.read:art-2',
          payload: {
            article: {
              id: 'art-2',
              title: 'Story 2',
              url: 'https://example.com/2',
            },
          },
        },
        // Duplicate idempotency key within the same batch must deduplicate cleanly
        {
          type: 'article.read' as const,
          timestamp: 1_700_100_000_003,
          idempotencyKey: 'op-batch:article.read:art-1',
          payload: {
            article: {
              id: 'art-1',
              title: 'Story 1',
              url: 'https://example.com/1',
            },
          },
        },
        {
          type: 'article.saved' as const,
          timestamp: 1_700_100_000_004,
          idempotencyKey: 'op-batch:article.saved:art-2',
          payload: {
            article: {
              id: 'art-2',
              title: 'Story 2',
              url: 'https://example.com/2',
            },
          },
        },
      ];

      const enqueueRes = enqueueWebhookEventsBatch(batchEvents);
      prepareSpy.mockRestore();

      // Hook A receives art-1 read, art-2 read, art-2 saved (3 queued + 1 duplicate deliveryId ref)
      // Hook B receives art-1 read, art-2 read (2 queued + 1 duplicate deliveryId ref)
      // Hook Broken fails art-1 read, art-2 read (2 failed + 1 duplicate deliveryId ref)
      expect(enqueueRes.queued).toBe(5);
      expect(enqueueRes.failed).toBe(2);
      expect(enqueueRes.deliveryIds).toHaveLength(10);
      expect(enqueueRes.errors).toHaveLength(2);
      expect(wakeSpy).toHaveBeenCalledTimes(1);
      // Cached once per enabled webhook (3 hooks), not 3 * 4 = 12 times
      expect(credSpy).toHaveBeenCalledTimes(3);

      // No secondary UPDATE webhook_deliveries SET job_id statements
      expect(
        preparedQueries.some(
          (sql) =>
            /UPDATE\s+webhook_deliveries/i.test(sql) && /job_id/i.test(sql),
        ),
      ).toBe(false);
      // Enabled webhooks and MAX(updated_at) queried once per webhook
      expect(
        preparedQueries.filter((sql) =>
          /FROM\s+webhooks\s+WHERE\s+enabled\s*=\s*1/i.test(sql),
        ),
      ).toHaveLength(1);

      const hookADeliveries = db
        .prepare(
          'SELECT id, job_id, updated_at FROM webhook_deliveries WHERE webhook_id = ? ORDER BY updated_at ASC',
        )
        .all(hookA) as Array<{
        id: string;
        job_id: string | null;
        updated_at: number;
      }>;
      expect(hookADeliveries).toHaveLength(3);
      // Duplicate idempotencyKey within the batch resolves to the exact same deterministic UUID
      expect(hookADeliveries[0].id).toBe(enqueueRes.deliveryIds[0]);
      expect(enqueueRes.deliveryIds[6]).toBe(enqueueRes.deliveryIds[0]);
      // Strictly increasing updated_at per webhook
      expect(hookADeliveries[1].updated_at).toBeGreaterThan(
        hookADeliveries[0].updated_at,
      );
      expect(hookADeliveries[2].updated_at).toBeGreaterThan(
        hookADeliveries[1].updated_at,
      );
      for (const row of hookADeliveries) {
        expect(row.job_id).toBeTruthy();
        const linkedJob = db
          .prepare('SELECT id, status FROM jobs WHERE id = ?')
          .get(row.job_id) as { id: string; status: string } | undefined;
        expect(linkedJob).toEqual({ id: row.job_id, status: 'queued' });
      }

      // Re-enqueueing the same batch is a full idempotent no-op
      const duplicateEnqueue = enqueueWebhookEventsBatch(batchEvents);
      expect(duplicateEnqueue.queued).toBe(0);
      expect(duplicateEnqueue.failed).toBe(0);

      // Drain queued jobs and verify dispatchWebhookEventsBatch settles an entire batch
      await runDueJobs({ maxJobs: 20, types: [WEBHOOK_DELIVER_JOB_TYPE] });
      fetchMock.mockClear();

      const settledBatch = await dispatchWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: 1_700_100_010_000,
          idempotencyKey: 'op-batch-2:article.saved:art-3',
          payload: {
            article: {
              id: 'art-3',
              title: 'Story 3',
              url: 'https://example.com/3',
            },
          },
        },
        {
          type: 'article.saved',
          timestamp: 1_700_100_010_001,
          idempotencyKey: 'op-batch-2:article.saved:art-4',
          payload: {
            article: {
              id: 'art-4',
              title: 'Story 4',
              url: 'https://example.com/4',
            },
          },
        },
      ]);
      expect(settledBatch).toMatchObject({
        queued: 2,
        delivered: 2,
        retrying: 0,
        failed: 0,
        lastStatus: 200,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Single-event helpers remain compatible
      const singleQueued = enqueueWebhookEventsBatch([
        {
          type: 'article.saved',
          timestamp: 1_700_100_020_000,
          payload: { article: { id: 'art-single', title: 'Single' } },
        },
      ]);
      expect(singleQueued.queued).toBe(1);
      await runDueJobs({ maxJobs: 10, types: [WEBHOOK_DELIVER_JOB_TYPE] });
    } finally {
      errorLog.mockRestore();
    }
  });

  it('dispatches batch webhooks end-to-end from applyArticleState and commitFetchedFeedResult', async () => {
    const { applyArticleState } = await import('./article-state');
    const { commitFetchedFeedResult } = await import('./feed/ingester');
    const db = getDb();
    const now = 1_700_200_000_000;

    db.prepare(
      `INSERT INTO feeds (id, title, url, site_url, enabled, created_at, updated_at)
       VALUES ('feed-batch-1', 'Batch Feed', 'https://example.com/rss.xml', 'https://example.com', 1, ?, ?)`,
    ).run(now, now);

    const hookId = await createWebhook(
      'End-to-End Batch Hook',
      WEBHOOK_URL,
      ['article.read', 'article.ingested'],
      'batch-secret',
    );

    const commitRes = commitFetchedFeedResult({
      feedId: 'feed-batch-1',
      now,
      fetchResult: {
        success: true,
        title: 'Batch Feed',
        link: 'https://example.com',
        items: [
          {
            guid: 'guid-b1',
            title: 'Ingested One',
            url: 'https://example.com/b1',
            summary: 'Summary 1',
            content: '<p>Body 1</p>',
            categories: [],
            publishedAt: new Date(now - 1000),
          },
          {
            guid: 'guid-b2',
            title: 'Ingested Two',
            url: 'https://example.com/b2',
            summary: 'Summary 2',
            content: '<p>Body 2</p>',
            categories: [],
            publishedAt: new Date(now - 500),
          },
        ],
      },
    });
    expect(commitRes.articlesNew).toBe(2);

    const articleIds = db
      .prepare(
        "SELECT id FROM articles WHERE feed_id = 'feed-batch-1' ORDER BY published_at ASC",
      )
      .pluck()
      .all() as string[];
    expect(articleIds).toHaveLength(2);

    // Wait for async runDueJobs triggered by commitFetchedFeedResult
    await vi.waitFor(() => {
      const deliveredIngested = db
        .prepare(
          "SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND event_type = 'article.ingested' AND status = 'delivered'",
        )
        .pluck()
        .get(hookId) as number;
      expect(deliveredIngested).toBe(2);
    });

    const stateRes = applyArticleState({
      articleIds,
      action: 'read',
      idempotencyKey: 'state-batch-read-1',
    });
    expect(stateRes.changes.filter((c) => c.changed)).toHaveLength(2);

    await vi.waitFor(() => {
      const deliveredRead = db
        .prepare(
          "SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND event_type = 'article.read' AND status = 'delivered'",
        )
        .pluck()
        .get(hookId) as number;
      expect(deliveredRead).toBe(2);
    });
  });

  it('preserves getWebhooks delivery previews, status counts, and skips empty legacy diagnostic deletes on recovery', async () => {
    const db = getDb();
    const hookEnabled = await createWebhook(
      'Enabled Hook',
      WEBHOOK_URL,
      ['article.saved'],
      'sec-1',
    );
    const hookDisabled = await createWebhook(
      'Disabled Hook',
      'https://8.8.8.8/disabled',
      ['article.saved'],
      'sec-2',
    );
    await updateWebhook(hookDisabled, { enabled: false });

    const baseTs = Date.now() + 10_000;
    const insertDelivery = db.prepare(
      `INSERT INTO webhook_deliveries (
        id, webhook_id, job_id, event_type, payload, status,
        attempts, max_attempts, response_status, duration_ms,
        error_message, next_retry_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, 1, 5, ?, 12, ?, NULL, ?, ?, ?)`,
    );

    // 18 deliveries on hookEnabled -> getWebhooks must cap recent_deliveries at 15 and extract previews safely
    for (let i = 0; i < 18; i++) {
      const payload =
        i === 17
          ? '{"malformed-json'
          : i === 16
            ? JSON.stringify({
                payload: { article: { title: 12345, url: ['not-a-string'] } },
              })
            : JSON.stringify({
                payload: {
                  article: {
                    title: `  Title ${i}  `,
                    url: `  https://example.com/item-${i}  `,
                  },
                },
              });
      const status = i === 15 ? 'failed' : i === 14 ? 'retrying' : 'delivered';
      insertDelivery.run(
        `en-del-${i}`,
        hookEnabled,
        'article.saved',
        payload,
        status,
        status === 'delivered' ? 200 : 502,
        status === 'delivered' ? '' : `Err ${i}`,
        status === 'delivered' ? baseTs + i : null,
        baseTs + i,
        baseTs + i,
      );
    }

    // Disabled hook has 1 failed + 2 paused (queued + retrying) + 1 webhook.test failed (excluded from counts)
    insertDelivery.run(
      'dis-failed',
      hookDisabled,
      'article.saved',
      '{}',
      'failed',
      500,
      'Server error',
      baseTs + 100,
      baseTs + 100,
      baseTs + 100,
    );
    insertDelivery.run(
      'dis-queued',
      hookDisabled,
      'article.saved',
      '{}',
      'queued',
      null,
      '',
      null,
      baseTs + 101,
      baseTs + 101,
    );
    insertDelivery.run(
      'dis-retrying',
      hookDisabled,
      'article.saved',
      '{}',
      'retrying',
      503,
      'Temp unavailable',
      null,
      baseTs + 102,
      baseTs + 102,
    );
    insertDelivery.run(
      'dis-test-failed',
      hookDisabled,
      'webhook.test',
      '{}',
      'failed',
      500,
      'Ping failed',
      baseTs + 103,
      baseTs + 103,
      baseTs + 103,
    );

    const rows = getWebhooks();
    const enRow = rows.find((r) => r.id === hookEnabled)!;
    const disRow = rows.find((r) => r.id === hookDisabled)!;

    expect(enRow.deliveries).toHaveLength(15);
    expect(enRow.deliveries[0]).toMatchObject({
      id: 'en-del-17',
      article_title: null,
      article_url: null,
    });
    expect(enRow.deliveries[1]).toMatchObject({
      id: 'en-del-16',
      article_title: null,
      article_url: null,
    });
    expect(enRow.deliveries[2]).toMatchObject({
      id: 'en-del-15',
      article_title: 'Title 15',
      article_url: 'https://example.com/item-15',
    });
    expect(enRow.retryable_failed_count).toBe(1);
    expect(enRow.failed_deliveries_count).toBe(2); // 1 failed + 1 retrying on enabled hook
    expect(enRow.paused_deliveries_count).toBe(0);

    expect(disRow.retryable_failed_count).toBe(1);
    expect(disRow.failed_deliveries_count).toBe(1);
    expect(disRow.paused_deliveries_count).toBe(2);

    // When app_error_logs has no webhook rows, a successful testWebhook recovery must NOT prepare DELETE FROM app_error_logs
    const preparedDeletes: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (/DELETE\s+FROM\s+app_error_logs/i.test(sql)) {
        preparedDeletes.push(sql);
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    const pingOk = await testWebhook(hookEnabled);
    prepareSpy.mockRestore();
    expect(pingOk.ok).toBe(true);
    expect(preparedDeletes).toEqual([]);
  });

  it('uses covering and expression indexes without full-history overflow scans across 10,000 ANALYZEd deliveries', async () => {
    const db = getDb();
    const now = 1_700_300_000_000;
    const hookIds: string[] = [];
    for (let h = 0; h < 5; h++) {
      const id = await createWebhook(
        `Plan Hook ${h}`,
        `https://1.1.1.${h + 1}/hook`,
        ['article.saved', 'article.read'],
        `sec-${h}`,
      );
      hookIds.push(id);
    }

    const largeHtml =
      '<p>' + 'lorem ipsum dolor sit amet '.repeat(200) + '</p>';
    const samplePayload = JSON.stringify({
      type: 'article.saved',
      timestamp: now,
      payload: {
        article: {
          id: 'art-plan',
          title: 'Query Plan Article',
          url: 'https://example.com/plan',
          content: largeHtml,
        },
      },
    });

    db.transaction(() => {
      const insertDel = db.prepare(
        `INSERT INTO webhook_deliveries (
          id, webhook_id, job_id, event_type, payload, status,
          attempts, max_attempts, response_status, duration_ms,
          error_message, next_retry_at, completed_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'article.saved', ?, ?, 1, 5, 200, 15, '', NULL, ?, ?, ?)`,
      );
      const insertJob = db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message,
          attempts, max_attempts, scheduled_at, started_at, completed_at, created_at
        ) VALUES (?, ?, ?, ?, '{}', '', 1, 5, ?, ?, ?, ?)`,
      );
      const insertErr = db.prepare(
        `INSERT INTO app_error_logs (id, source, message, details, created_at)
         VALUES (?, ?, 'err', ?, ?)`,
      );

      for (let i = 0; i < 10_000; i++) {
        const hookId = hookIds[i % 5];
        const status =
          i % 250 === 0 ? 'failed' : i % 200 === 1 ? 'retrying' : 'delivered';
        const ts = now + i;
        const delId = `plan-del-${i}`;
        const jobId = `plan-job-${i}`;
        insertDel.run(
          delId,
          hookId,
          status === 'retrying' ? jobId : null,
          samplePayload,
          status,
          status === 'delivered' ? ts : null,
          ts,
          ts,
        );
        if (i < 1_000) {
          const jobStatus = i < 50 ? 'queued' : 'completed';
          insertJob.run(
            jobId,
            WEBHOOK_DELIVER_JOB_TYPE,
            jobStatus,
            JSON.stringify({ deliveryId: delId, webhookId: hookId }),
            ts,
            ts,
            jobStatus === 'completed' ? ts : null,
            ts,
          );
        }
      }

      for (let i = 0; i < 500; i++) {
        insertErr.run(
          `err-${i}`,
          i % 20 === 0 ? 'webhooks' : 'feed.ingester',
          JSON.stringify({ webhookId: hookIds[0] }),
          now + i,
        );
      }
    }).immediate();

    db.exec('ANALYZE');

    const explain = (sql: string, ...params: unknown[]): string => {
      const rows = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params) as Array<{ detail: string }>;
      return rows.map((r) => r.detail).join('\n');
    };

    // 1. readMaxWebhookDeliveryUpdatedAt
    const maxPlan = explain(
      'SELECT MAX(updated_at) AS max_updated_at FROM webhook_deliveries WHERE webhook_id = ?',
      hookIds[0],
    );
    expect(maxPlan).toContain(
      'USING COVERING INDEX idx_webhook_deliveries_webhook_activity',
    );
    expect(maxPlan).not.toMatch(/SCAN webhook_deliveries\b/);

    // 2. getWebhooks subqueries (recent deliveries, latest activity, latest failed event, status counts, error logs)
    const recentPlan = explain(
      `SELECT d.id, d.status
       FROM webhooks w
       JOIN webhook_deliveries d
         ON d.rowid IN (
           SELECT recent.rowid
           FROM webhook_deliveries recent
           WHERE recent.webhook_id = w.id
           ORDER BY recent.created_at DESC, recent.rowid DESC
           LIMIT ?
         )
       ORDER BY d.webhook_id ASC, d.created_at DESC, d.rowid DESC`,
      15,
    );
    expect(recentPlan).toContain(
      'USING COVERING INDEX idx_webhook_deliveries_webhook_created',
    );
    expect(recentPlan).toContain(
      'SEARCH d USING INTEGER PRIMARY KEY (rowid=?)',
    );
    expect(recentPlan).not.toMatch(/SCAN (?:d|recent|webhook_deliveries)\b/);

    const sentinel = -9_000_000_000_000_000;
    const latestActivityPlan = explain(
      `SELECT d.id, d.status
       FROM webhooks w
       JOIN webhook_deliveries d
         ON d.rowid = (
           SELECT act.rowid
           FROM webhook_deliveries act
           WHERE act.webhook_id = w.id
             AND act.updated_at = NULLIF(
               MAX(
                 COALESCE((SELECT MAX(r.updated_at) FROM webhook_deliveries r WHERE r.webhook_id = w.id AND r.status = 'delivered'), ${sentinel}),
                 COALESCE((SELECT MAX(r.updated_at) FROM webhook_deliveries r WHERE r.webhook_id = w.id AND r.status = 'retrying'), ${sentinel}),
                 COALESCE((SELECT MAX(r.updated_at) FROM webhook_deliveries r WHERE r.webhook_id = w.id AND r.status = 'failed'), ${sentinel})
               ),
               ${sentinel}
             )
             AND act.status IN ('delivered', 'retrying', 'failed')
           ORDER BY act.created_at DESC, act.rowid DESC
           LIMIT 1
         )`,
    );
    expect(latestActivityPlan).toContain(
      'USING COVERING INDEX idx_webhook_deliveries_webhook_status_updated',
    );
    expect(latestActivityPlan).toContain(
      'USING INDEX idx_webhook_deliveries_webhook_activity',
    );
    expect(latestActivityPlan).toContain(
      'SEARCH d USING INTEGER PRIMARY KEY (rowid=?)',
    );
    expect(latestActivityPlan).not.toMatch(
      /SCAN (?:d|act|r|webhook_deliveries)\b/,
    );

    const countsPlan = explain(
      `SELECT webhook_id, COUNT(*)
       FROM (
         SELECT w.id AS webhook_id, 1 AS enabled, d.status
         FROM webhooks w
         JOIN webhook_deliveries d
           ON d.webhook_id = w.id
          AND d.status IN ('failed', 'retrying')
          AND d.event_type != 'webhook.test'
         WHERE w.enabled = 1
         UNION ALL
         SELECT w.id AS webhook_id, 0 AS enabled, d.status
         FROM webhooks w
         JOIN webhook_deliveries d
           ON d.webhook_id = w.id
          AND d.status IN ('failed', 'queued', 'retrying', 'processing')
          AND d.event_type != 'webhook.test'
         WHERE w.enabled = 0
       )
       GROUP BY webhook_id`,
    );
    expect(countsPlan).toContain(
      'USING INDEX idx_webhook_deliveries_webhook_status_updated',
    );
    expect(countsPlan).not.toMatch(/SCAN d\b/);

    // 3. readActiveJobByStatus
    const activeJobPlan = explain(
      `SELECT * FROM jobs
       WHERE type = ?
         AND status IN ('queued', 'processing')
         AND status = ?
         AND CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.deliveryId') END = ?
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      WEBHOOK_DELIVER_JOB_TYPE,
      'queued',
      'plan-del-1',
    );
    expect(activeJobPlan).toContain(
      'USING INDEX idx_jobs_active_delivery_lookup',
    );
    expect(activeJobPlan).not.toMatch(/SCAN jobs\b/);

    // 4. supersedeWebhookDeliveryJobs (both deliveryId and webhookId variants)
    const supersedeByDeliveryPlan = explain(
      `SELECT id, status, result FROM jobs
       WHERE type = ?
         AND status IN ('queued', 'processing')
         AND CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.deliveryId') END = ?`,
      WEBHOOK_DELIVER_JOB_TYPE,
      'plan-del-1',
    );
    expect(supersedeByDeliveryPlan).toContain(
      'USING INDEX idx_jobs_active_delivery_lookup',
    );

    const supersedeByWebhookPlan = explain(
      `SELECT id, status, result FROM jobs
       WHERE type = ?
         AND status IN ('queued', 'processing')
         AND CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.webhookId') END = ?`,
      WEBHOOK_DELIVER_JOB_TYPE,
      hookIds[0],
    );
    expect(supersedeByWebhookPlan).toContain(
      'USING INDEX idx_jobs_active_webhook_lookup',
    );

    // 5. clearLegacyWebhookDiagnosticsOnRecovery
    const diagExistsPlan = explain(
      `SELECT 1 FROM app_error_logs
       WHERE source IN ('webhooks', 'webhook.dispatch')
       LIMIT 1`,
    );
    expect(diagExistsPlan).toContain(
      'USING COVERING INDEX idx_app_error_logs_source_created',
    );

    const diagLegacyPlan = explain(
      `SELECT 1 FROM app_error_logs
       WHERE source IN ('webhooks', 'webhook.dispatch')
         AND json_valid(details) = 1
         AND json_extract(details, '$.webhookId') = ?
         AND COALESCE(json_extract(details, '$.deliveryId'), '') = ''
       LIMIT 1`,
      hookIds[0],
    );
    expect(diagLegacyPlan).toContain(
      'USING INDEX idx_app_error_logs_source_created',
    );
    expect(diagLegacyPlan).not.toMatch(/SCAN app_error_logs\b/);
  });

  it('patches authHeader and customHeaders granularly, normalizes preset schemes, and guards unreadable partial merges', async () => {
    const originalSecret = process.env.APP_SECRET;
    const { WebhookValidationError } = await import('./webhooks');
    const tokenPrefix = `${'Tok'}${'en'}`;
    const bearerPrefix = `${'Bea'}${'rer'}`;
    const basicPrefix = `${'Bas'}${'ic'}`;

    let hookId = '';
    try {
      hookId = await createWebhook(
        'Granular Header Hook',
        'https://1.1.1.1/api/bookmarks/',
        ['article.saved'],
        undefined,
        {
          preset: 'linkding',
          headers: {
            Authorization: `${tokenPrefix} initial-ld`,
            'CF-Access-Client-Id': 'cf-id-1',
            'X-Trace': 'v1',
          },
        },
      );

      const readSentHeaders = async (): Promise<Headers> => {
        let seen: Headers | null = null;
        fetchMock.mockImplementationOnce(
          async (_input: string | URL, init?: RequestInit) => {
            seen = new Headers(init?.headers);
            return new Response('OK', { status: 200 });
          },
        );
        const res = await testWebhook(hookId);
        expect(res.ok).toBe(true);
        return seen!;
      };

      // 1. Independent authHeader rotation preserves custom headers and normalizes bare token to preset scheme
      await updateWebhook(hookId, { authHeader: 'rotated-ld' });
      let sent = await readSentHeaders();
      expect(sent.get('authorization')).toBe(`${tokenPrefix} rotated-ld`);
      expect(sent.get('cf-access-client-id')).toBe('cf-id-1');
      expect(sent.get('x-trace')).toBe('v1');

      // 2. Independent customHeaders patch preserves Authorization and untouched custom headers
      await updateWebhook(hookId, {
        customHeaders: {
          'x-trace': null,
          'X-Region': 'eu-west',
        },
      });
      sent = await readSentHeaders();
      expect(sent.get('authorization')).toBe(`${tokenPrefix} rotated-ld`);
      expect(sent.get('cf-access-client-id')).toBe('cf-id-1');
      expect(sent.get('x-trace')).toBeNull();
      expect(sent.get('x-region')).toBe('eu-west');

      const projected = getWebhooks().find((h) => h.id === hookId)!;
      expect(projected).toMatchObject({
        has_auth_header: true,
        custom_header_names: ['CF-Access-Client-Id', 'X-Region'],
        header_count: 3,
      });

      // 3. Reject Authorization inside customHeaders and reject simultaneous headers + authHeader/customHeaders
      await expect(
        updateWebhook(hookId, {
          customHeaders: { Authorization: `${bearerPrefix} nope` },
        }),
      ).rejects.toThrow(WebhookValidationError);
      await expect(
        updateWebhook(hookId, {
          headers: { 'X-One': '1' },
          authHeader: 'conflict',
        }),
      ).rejects.toThrow(WebhookValidationError);

      // 4. Switching service presets normalizes stored Token <-> Bearer prefixes without re-entering token
      await updateWebhook(hookId, { preset: 'karakeep' });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${bearerPrefix} rotated-ld`,
      );

      await updateWebhook(hookId, { preset: 'readwise' });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${tokenPrefix} rotated-ld`,
      );

      await updateWebhook(hookId, { preset: 'wallabag' });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${bearerPrefix} rotated-ld`,
      );

      await updateWebhook(hookId, { preset: 'linkding' });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${tokenPrefix} rotated-ld`,
      );

      // 5. Preserve Basic and custom Authorization values when switching to json or service presets
      await updateWebhook(hookId, {
        preset: 'json',
        authHeader: `${basicPrefix} dXNlcjpwYXNz`,
      });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${basicPrefix} dXNlcjpwYXNz`,
      );

      await updateWebhook(hookId, { preset: 'karakeep' });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${basicPrefix} dXNlcjpwYXNz`,
      );

      await updateWebhook(hookId, {
        preset: 'json',
        authHeader: 'ApiKey custom-scheme-99',
      });
      expect((await readSentHeaders()).get('authorization')).toBe(
        'ApiKey custom-scheme-99',
      );
      await updateWebhook(hookId, { preset: 'readwise' });
      expect((await readSentHeaders()).get('authorization')).toBe(
        'ApiKey custom-scheme-99',
      );

      // 6. Clear authHeader independently, then clear customHeaders independently
      await updateWebhook(hookId, { authHeader: null });
      sent = await readSentHeaders();
      expect(sent.get('authorization')).toBeNull();
      expect(sent.get('cf-access-client-id')).toBe('cf-id-1');

      await updateWebhook(hookId, { authHeader: 'restored-rdw' });
      await updateWebhook(hookId, { customHeaders: null });
      sent = await readSentHeaders();
      expect(sent.get('authorization')).toBe(`${tokenPrefix} restored-rdw`);
      expect(sent.get('cf-access-client-id')).toBeNull();
      expect(sent.get('x-region')).toBeNull();

      // 7. When headers_unreadable is true, reject partial granular merges unless both groups are cleared or replaced
      process.env.APP_SECRET = 'f'.repeat(32);
      expect(
        getWebhooks().find((h) => h.id === hookId)?.headers_unreadable,
      ).toBe(true);

      await expect(
        updateWebhook(hookId, { authHeader: 'only-auth' }),
      ).rejects.toThrow(WebhookValidationError);
      await expect(
        updateWebhook(hookId, { customHeaders: { 'X-Only': '1' } }),
      ).rejects.toThrow(WebhookValidationError);
      await expect(
        updateWebhook(hookId, { authHeader: 'only-auth', customHeaders: {} }),
      ).rejects.toThrow(WebhookValidationError);
      await expect(
        updateWebhook(hookId, {
          authHeader: 'only-auth',
          customHeaders: { 'X-Old': null },
        }),
      ).rejects.toThrow(WebhookValidationError);

      await updateWebhook(hookId, {
        authHeader: 'fresh-rdw-key',
        customHeaders: null,
      });
      const recovered = getWebhooks().find((h) => h.id === hookId)!;
      expect(recovered).toMatchObject({
        headers_unreadable: false,
        has_auth_header: true,
        custom_header_names: [],
      });
      expect((await readSentHeaders()).get('authorization')).toBe(
        `${tokenPrefix} fresh-rdw-key`,
      );
    } finally {
      process.env.APP_SECRET = originalSecret;
      if (hookId) deleteWebhook(hookId);
    }
  });

  it('rejects synthetic webhook.test replays, preserves existing max_attempts, and enforces replay confirmation guards', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = getDb();
    const {
      WebhookDisabledError,
      WebhookReplayConfirmationRequiredError,
      WebhookValidationError,
    } = await import('./webhooks');

    let hookId = '';
    try {
      hookId = await createWebhook('Replay Guard Hook', WEBHOOK_URL, [
        'article.saved',
      ]);

      // 1. Synthetic webhook.test delivery rows cannot be replayed
      fetchMock.mockResolvedValueOnce(new Response('Pong', { status: 200 }));
      await testWebhook(hookId);
      const testDeliveryId = db
        .prepare(
          "SELECT id FROM webhook_deliveries WHERE webhook_id = ? AND event_type = 'webhook.test' LIMIT 1",
        )
        .pluck()
        .get(hookId) as string;
      expect(testDeliveryId).toBeTruthy();

      await expect(
        replayWebhookDelivery(hookId, testDeliveryId, { confirm: true }),
      ).rejects.toThrow(WebhookValidationError);

      // 2. Replay preserves custom existing.max_attempts instead of resetting to 4
      fetchMock.mockResolvedValueOnce(
        new Response('Permanent Bad Request', { status: 400 }),
      );
      const dispatched = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: 1700060000000,
        payload: {
          article: {
            id: 'replay-guard-art',
            title: 'Replay Guard Story',
            url: 'https://example.com/replay-guard',
          },
        },
      });
      const deliveryId = dispatched.deliveryIds[0]!;
      db.prepare(
        'UPDATE webhook_deliveries SET max_attempts = 7 WHERE id = ?',
      ).run(deliveryId);

      fetchMock.mockResolvedValueOnce(
        new Response('Temporary Upstream Error', { status: 503 }),
      );
      const retriedSummary = await replayWebhookDelivery(hookId, deliveryId);
      expect(retriedSummary).toMatchObject({
        id: deliveryId,
        status: 'retrying',
        attempts: 1,
        max_attempts: 7,
      });
      const replayJobRow = db
        .prepare(
          'SELECT j.max_attempts FROM webhook_deliveries d JOIN jobs j ON j.id = d.job_id WHERE d.id = ?',
        )
        .get(deliveryId) as { max_attempts: number };
      expect(replayJobRow.max_attempts).toBe(7);

      // 3. Delivered row requires confirmation when requireConfirmForDelivered is true
      fetchMock.mockResolvedValueOnce(new Response('OK', { status: 200 }));
      const deliveredSummary = await replayWebhookDelivery(hookId, deliveryId);
      expect(deliveredSummary).toMatchObject({
        id: deliveryId,
        status: 'delivered',
        max_attempts: 7,
      });

      fetchMock.mockClear();
      await expect(
        replayWebhookDelivery(hookId, deliveryId, {
          requireConfirmForDelivered: true,
        }),
      ).rejects.toThrow(WebhookReplayConfirmationRequiredError);
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockResolvedValueOnce(
        new Response('Confirmed Duplicate', { status: 200 }),
      );
      const confirmedDelivered = await replayWebhookDelivery(
        hookId,
        deliveryId,
        {
          confirm: true,
          requireConfirmForDelivered: true,
        },
      );
      expect(confirmedDelivered.status).toBe('delivered');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 4. Disabled hook throws WebhookDisabledError unless confirm: true is supplied
      await updateWebhook(hookId, { enabled: false });
      fetchMock.mockClear();
      await expect(replayWebhookDelivery(hookId, deliveryId)).rejects.toThrow(
        WebhookDisabledError,
      );
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockResolvedValueOnce(
        new Response('Confirmed Disabled Replay', { status: 200 }),
      );
      const confirmedDisabled = await replayWebhookDelivery(
        hookId,
        deliveryId,
        {
          confirm: true,
          requireConfirmForDelivered: true,
        },
      );
      expect(confirmedDisabled).toMatchObject({
        id: deliveryId,
        status: 'delivered',
        max_attempts: 7,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      if (hookId) deleteWebhook(hookId);
      errorLog.mockRestore();
    }
  });

  it('enforces disable guards on retried and replayed deliveries, limits confirmed disabled replays to one attempt, and excludes active jobs from paused_deliveries_count', async () => {
    const db = getDb();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    let hookId: string | null = null;

    try {
      hookId = await createWebhook(
        'Disable Guard Hook',
        WEBHOOK_URL,
        ['article.saved'],
        'guard-secret',
      );

      // 1. Seed a permanently failed delivery, bulk-retry it into retrying (503), then disable the webhook.
      fetchMock.mockResolvedValueOnce(
        new Response('Bad Request', { status: 400 }),
      );
      const initialDispatch = await dispatchWebhookEvent({
        type: 'article.saved',
        timestamp: 1700500000000,
        payload: {
          article: {
            id: 'disable-guard-art',
            title: 'Disable Guard Story',
            url: 'https://example.com/disable-guard',
          },
        },
      });
      const deliveryId = initialDispatch.deliveryIds[0]!;
      expect(
        db
          .prepare('SELECT status FROM webhook_deliveries WHERE id = ?')
          .get(deliveryId),
      ).toEqual({ status: 'failed' });

      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(
        new Response('Temporary Outage', { status: 503 }),
      );
      const bulkRetry = await retryFailedWebhookDeliveries(hookId);
      expect(bulkRetry).toMatchObject({
        retried: 1,
        retrying: 1,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const retryingAfterBulk = db
        .prepare(
          'SELECT status, job_id, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(deliveryId) as {
        status: string;
        job_id: string | null;
        next_retry_at: number | null;
      };
      expect(retryingAfterBulk.status).toBe('retrying');
      expect(retryingAfterBulk.job_id).toBeTruthy();

      await updateWebhook(hookId, { enabled: false });
      fetchMock.mockClear();
      await runDueJobs({
        now: (retryingAfterBulk.next_retry_at ?? Date.now()) + 60_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(fetchMock).not.toHaveBeenCalled();

      expect(
        db
          .prepare(
            'SELECT status, job_id, next_retry_at FROM webhook_deliveries WHERE id = ?',
          )
          .get(deliveryId),
      ).toEqual({
        status: 'retrying',
        job_id: null,
        next_retry_at: null,
      });
      expect(
        getWebhooks().find((h) => h.id === hookId)?.paused_deliveries_count,
      ).toBe(1);

      // 2. Re-enable, replay into retrying (503), then disable again -> zero further outbound HTTP requests.
      await updateWebhook(hookId, { enabled: true });
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(
        new Response('Still Down', { status: 503 }),
      );
      const enabledReplay = await replayWebhookDelivery(hookId, deliveryId);
      expect(enabledReplay.status).toBe('retrying');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await updateWebhook(hookId, { enabled: false });
      fetchMock.mockClear();
      await runDueJobs({
        now: (enabledReplay.next_retry_at ?? Date.now()) + 60_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        getWebhooks().find((h) => h.id === hookId)?.paused_deliveries_count,
      ).toBe(1);

      // 3. Confirmed replay on a disabled webhook sends exactly one outbound attempt.
      // If that attempt fails with 503, it pauses and schedules zero background retries.
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(
        new Response('Retryable 503', { status: 503 }),
      );
      const disabledReplay = await replayWebhookDelivery(hookId, deliveryId, {
        confirm: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(disabledReplay).toMatchObject({
        id: deliveryId,
        status: 'retrying',
        attempts: 1,
        response_status: 503,
        next_retry_at: null,
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM jobs WHERE type = ? AND status IN ('queued', 'processing') AND json_extract(payload, '$.deliveryId') = ?",
          )
          .get(WEBHOOK_DELIVER_JOB_TYPE, deliveryId),
      ).toEqual({ count: 0 });
      expect(
        getWebhooks().find((h) => h.id === hookId)?.paused_deliveries_count,
      ).toBe(1);

      fetchMock.mockClear();
      await runDueJobs({
        now: Date.now() + 3_600_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // 4. paused_deliveries_count excludes any delivery that still has an active queued/processing job.
      const activeJobId = 'active-job-for-disabled-hook';
      const activeNow = Date.now();
      db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message,
          attempts, max_attempts, scheduled_at, started_at, completed_at, created_at
        ) VALUES (?, ?, 'queued', ?, '{}', '', 0, 5, ?, NULL, NULL, ?)`,
      ).run(
        activeJobId,
        WEBHOOK_DELIVER_JOB_TYPE,
        JSON.stringify({ deliveryId, webhookId: hookId }),
        activeNow + 60_000,
        activeNow,
      );
      db.prepare('UPDATE webhook_deliveries SET job_id = ? WHERE id = ?').run(
        activeJobId,
        deliveryId,
      );
      expect(
        getWebhooks().find((h) => h.id === hookId)?.paused_deliveries_count,
      ).toBe(0);
    } finally {
      if (hookId) deleteWebhook(hookId);
      errorLog.mockRestore();
    }
  });

  it('clears recovered unreadable-credential errors from getWebhooks and app_error_logs while preserving non-credential test failures', async () => {
    const db = getDb();
    const originalSecret = process.env.APP_SECRET;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    let hookId: string | null = null;

    try {
      process.env.APP_SECRET = 'a'.repeat(32);
      hookId = await createWebhook(
        'Recoverable Secret Hook',
        WEBHOOK_URL,
        ['article.saved'],
        'recoverable-signing-secret',
      );

      // Mismatch APP_SECRET and trigger a failed webhook.test ping
      process.env.APP_SECRET = 'b'.repeat(32);
      const mismatchedTest = await testWebhook(hookId);
      expect(mismatchedTest.ok).toBe(false);
      expect(mismatchedTest.error).toContain('signing secret is unreadable');

      const mismatchedView = getWebhooks().find((h) => h.id === hookId);
      expect(mismatchedView).toMatchObject({
        secret_unreadable: true,
        last_error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      });
      expect(mismatchedView?.last_failure).not.toBeNull();
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_error_logs WHERE json_extract(details, '$.webhookId') = ?",
          )
          .pluck()
          .get(hookId),
      ).toBe(1);

      // Restore APP_SECRET: getWebhooks immediately clears stale unreadable-secret diagnostics
      process.env.APP_SECRET = 'a'.repeat(32);
      const recoveredView = getWebhooks().find((h) => h.id === hookId);
      expect(recoveredView).toMatchObject({
        has_secret: 1,
        secret_unreadable: false,
        last_error: null,
        last_failure: null,
      });

      // reconcileWebhookDeliveries clears stale unreadable-credential app_error_logs without re-enqueuing webhook.test
      const reconcileResult = reconcileWebhookDeliveries({ webhookId: hookId });
      expect(reconcileResult.requeued).toBe(0);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_error_logs WHERE json_extract(details, '$.webhookId') = ?",
          )
          .pluck()
          .get(hookId),
      ).toBe(0);

      // Non-credential test failures remain visible in last_error and last_failure
      fetchMock.mockResolvedValueOnce(
        new Response('Service Unavailable', {
          status: 503,
          statusText: 'Service Unavailable',
        }),
      );
      const realTestFailure = await testWebhook(hookId);
      expect(realTestFailure.ok).toBe(false);
      const afterRealFailure = getWebhooks().find((h) => h.id === hookId);
      expect(afterRealFailure?.last_error).toContain('HTTP 503');
      expect(afterRealFailure?.last_failure).toMatchObject({
        event: 'webhook.test',
        status: 'failed',
        responseStatus: 503,
      });
    } finally {
      process.env.APP_SECRET = originalSecret;
      if (hookId) deleteWebhook(hookId);
      errorLog.mockRestore();
    }
  });

  it('retries more than 500 failed deliveries using chunked ID queries', async () => {
    const fetchMock = vi.fn(async () => new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    let hookId = '';
    try {
      hookId = await createWebhook(
        'Chunked Retry Hook',
        'https://1.1.1.1/chunked-retry',
        ['article.saved'],
      );
      const db = getDb();
      const totalFailed = 550;
      const baseTime = Date.now() - 10_000;
      const insertDelivery = db.prepare(
        `INSERT INTO webhook_deliveries (
          id, webhook_id, job_id, event_type, payload, status,
          attempts, max_attempts, response_status, duration_ms,
          error_message, next_retry_at, completed_at, created_at, updated_at
        ) VALUES (?, ?, NULL, 'article.saved', ?, 'failed', 1, 5, 400, 12, 'HTTP 400: Bad Request', NULL, ?, ?, ?)`,
      );
      db.transaction(() => {
        for (let i = 0; i < totalFailed; i++) {
          const ts = baseTime + i;
          insertDelivery.run(
            `chunked-retry-del-${i}`,
            hookId,
            JSON.stringify({
              type: 'article.saved',
              timestamp: ts,
              payload: {
                article: {
                  id: `chunked-art-${i}`,
                  title: `Chunked Story ${i}`,
                  url: `https://example.com/chunked-${i}`,
                },
              },
            }),
            ts,
            ts,
            ts,
          );
        }
      }).immediate();

      const result = await retryFailedWebhookDeliveries(hookId);
      expect(result).toEqual({
        ok: true,
        retried: totalFailed,
        delivered: totalFailed,
        retrying: 0,
        failed: 0,
        error: null,
      });
      expect(fetchMock).toHaveBeenCalledTimes(totalFailed);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND status = 'delivered'",
          )
          .pluck()
          .get(hookId),
      ).toBe(totalFailed);
    } finally {
      if (hookId) deleteWebhook(hookId);
    }
  });
});
