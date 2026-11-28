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
  dispatchManualArticleSave,
  dispatchWebhookEvent,
  deleteWebhook,
  getWebhooks,
  replayWebhookDelivery,
  testWebhook,
  updateWebhook,
  validatePublicUrlWithDns,
} from './webhooks';
import {
  reclaimInterruptedProcessingJobs,
  runDueJobs,
  WEBHOOK_DELIVER_JOB_TYPE,
} from './feed/job-queue';
import { pruneOperationalHistory } from './logging';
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
          'SELECT status, next_retry_at FROM webhook_deliveries WHERE id = ?',
        )
        .get(crashDeliveryId) as { status: string; next_retry_at: number };
      expect(afterRecovery.status).toBe('retrying');
      expect(afterRecovery.next_retry_at).toBeGreaterThanOrEqual(now);

      await runDueJobs({
        now: afterRecovery.next_retry_at + 1_000,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
      const recoveredDelivery = db
        .prepare('SELECT status, attempts FROM webhook_deliveries WHERE id = ?')
        .get(crashDeliveryId) as { status: string; attempts: number };
      expect(recoveredDelivery).toEqual({ status: 'delivered', attempts: 2 });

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

    // Insert 31-day-old finished webhook_deliver job and delivery and verify pruneOperationalHistory cleans them
    const thirtyOneDaysAgo = now - 31 * 24 * 60 * 60 * 1000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES ('old-wh-job', ?, 'completed', '{}', 1, 4, ?, ?)`,
    ).run(WEBHOOK_DELIVER_JOB_TYPE, thirtyOneDaysAgo, thirtyOneDaysAgo);
    db.prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, job_id, event_type, payload, status, attempts, max_attempts, completed_at, created_at, updated_at)
       VALUES ('old-wh-del', ?, NULL, 'article.manual_save', '{}', 'delivered', 1, 4, ?, ?, ?)`,
    ).run(hookId, thirtyOneDaysAgo, thirtyOneDaysAgo, thirtyOneDaysAgo);

    pruneOperationalHistory(now);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'old-wh-job'").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare("SELECT id FROM webhook_deliveries WHERE id = 'old-wh-del'")
        .get(),
    ).toBeUndefined();

    deleteWebhook(hookId);
  });
});
