import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { createReadToken } from '#lib/server/auth/tokens.ts';
import { encrypt } from '#lib/server/ai/crypto.ts';
import { getPollableFeeds, stopPolling } from '#lib/server/poller.ts';
import {
  dispatchAllFeedsRefresh,
  getAllFeedHealth,
  getFeedHealth,
} from '#lib/server/feed-management.ts';

const pollerMocks = vi.hoisted(() => ({
  wakePoller: vi.fn(),
  scheduleNextPoll: vi.fn(),
}));

vi.mock('#lib/server/poller.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/poller.ts')>();
  return {
    ...actual,
    wakePoller: pollerMocks.wakePoller,
    scheduleNextPoll: pollerMocks.scheduleNextPoll,
  };
});
import { exportOpml } from '#lib/server/opml.ts';
import {
  findWebhookFeedByToken,
  generateWebhookIngestToken,
  hashWebhookTokenSecret,
  MAX_WEBHOOK_INGEST_BODY_BYTES,
  WEBHOOK_FEED_URL_PREFIX,
  WEBHOOK_SOURCE_TYPE,
} from '#lib/server/webhook-ingest.ts';
import {
  GET as getFeeds,
  POST as postFeeds,
} from '../../routes/api/feeds/+server.ts';
import {
  GET as getFeedById,
  PATCH as patchFeedById,
  POST as postFeedById,
} from '../../routes/api/feeds/[id]/+server.ts';
import { POST as batchFeeds } from '../../routes/api/feeds/batch/+server.ts';
import { POST as refreshFeedById } from '../../routes/api/feeds/[id]/refresh/+server.ts';
import { POST as postWebhookIngest } from '../../routes/api/ingest/webhook/[token]/+server.ts';
import { handle } from '../../hooks.server.ts';

function makeAuthLocals() {
  return { sessionId: 'test-session', userId: 'admin' };
}

describe('Per-feed JSON webhook push ingestion', () => {
  let testDb: TestDbHandle;

  beforeEach(() => {
    testDb = createTestDb('feed-me-maybe-webhook-ingest-');
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
  });

  afterEach(() => {
    testDb.cleanup();
  });

  afterAll(() => {
    stopPolling();
  });

  it('creates a webhook feed with synthetic URL, hashed token, and redacted list/detail responses', async () => {
    const createReq = new Request('http://localhost:5173/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_type: 'webhook',
        title: 'Server Alerts',
        category: 'Ops',
      }),
    });
    const createRes = await postFeeds({
      request: createReq,
      locals: makeAuthLocals(),
      url: new URL(createReq.url),
    } as Parameters<typeof postFeeds>[0]);

    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(createRes.headers.get('Referrer-Policy')).toBe('no-referrer');

    const created = (await createRes.json()) as {
      feed: Record<string, unknown>;
      webhookToken: string;
      webhookPath: string;
      webhookUrl: string;
    };
    expect(created.feed.source_type).toBe(WEBHOOK_SOURCE_TYPE);
    expect(created.feed.url).toBe(
      `${WEBHOOK_FEED_URL_PREFIX}${created.feed.id}`,
    );
    expect(created.feed.title).toBe('Server Alerts');
    expect(created.feed.category).toBe('Ops');
    expect(created.feed.webhook_token_hash).toBeUndefined();
    expect(typeof created.feed.webhook_token_prefix).toBe('string');
    expect(created.webhookToken.startsWith('fmm_wh_')).toBe(true);
    expect(created.webhookUrl).toBe(
      `http://localhost:5173/api/ingest/webhook/${created.webhookToken}`,
    );

    // Stored in DB as SHA-256 hash, never plaintext
    const dbRow = testDb.db
      .prepare(
        'SELECT webhook_token_prefix, webhook_token_hash FROM feeds WHERE id = ?',
      )
      .get(created.feed.id) as {
      webhook_token_prefix: string;
      webhook_token_hash: string;
    };
    expect(dbRow.webhook_token_hash).toBe(
      hashWebhookTokenSecret(created.webhookToken),
    );
    expect(dbRow.webhook_token_hash).not.toContain(created.webhookToken);

    // List and detail responses never leak token hash or plaintext secret
    const listRes = await getFeeds({
      locals: makeAuthLocals(),
    } as Parameters<typeof getFeeds>[0]);
    const listJson = (await listRes.json()) as {
      feeds: Array<Record<string, unknown>>;
    };
    expect(listJson.feeds).toHaveLength(1);
    expect(listJson.feeds[0].webhook_token_hash).toBeUndefined();
    expect(listJson.feeds[0].webhook_token_prefix).toBe(
      dbRow.webhook_token_prefix,
    );
    expect(JSON.stringify(listJson)).not.toContain(created.webhookToken);

    const detailRes = await getFeedById({
      params: { id: String(created.feed.id) },
      locals: makeAuthLocals(),
    } as Parameters<typeof getFeedById>[0]);
    const detailJson = (await detailRes.json()) as {
      feed: Record<string, unknown>;
    };
    expect(detailJson.feed.webhook_token_hash).toBeUndefined();
    expect(detailJson.feed.webhook_token_prefix).toBe(
      dbRow.webhook_token_prefix,
    );
    expect(JSON.stringify(detailJson)).not.toContain(created.webhookToken);
  });

  it('ingests sanitized articles, applies filter rules and auto-tagging, and deduplicates repeats', async () => {
    const createReq = new Request('http://localhost:5173/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_type: 'webhook',
        title: 'Deploy Alerts',
      }),
    });
    const createRes = await postFeeds({
      request: createReq,
      locals: makeAuthLocals(),
      url: new URL(createReq.url),
    } as Parameters<typeof postFeeds>[0]);
    const { feed, webhookToken } = (await createRes.json()) as {
      feed: { id: string };
      webhookToken: string;
    };

    // Configure block_rules and auto_tag_rules on the webhook feed
    testDb.db
      .prepare(
        `UPDATE feeds
         SET block_rules = ?, auto_tag_rules = ?
         WHERE id = ?`,
      )
      .run('title:noise', 'incident <= title:outage', feed.id);

    const payload = {
      title: 'Database outage on db-01',
      url: 'https://status.example.com/incidents/42',
      content_html:
        '<p>Primary replication lag exceeded threshold.</p><script>alert(1)</script>',
      author: 'Alertmanager',
      published_at: '2026-12-28T10:00:00Z',
      tags: ['database', 'critical'],
      guid: 'inc-42',
    };

    const ingestRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);

    expect(ingestRes.status).toBe(201);
    expect(ingestRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(ingestRes.headers.get('Referrer-Policy')).toBe('no-referrer');
    const ingestJson = (await ingestRes.json()) as {
      ok: boolean;
      articlesNew: number;
      deduplicated: boolean;
    };
    expect(ingestJson.ok).toBe(true);
    expect(ingestJson.articlesNew).toBe(1);
    expect(ingestJson.deduplicated).toBe(false);

    const article = testDb.db
      .prepare(
        'SELECT id, title, url, author, content, categories FROM articles WHERE feed_id = ?',
      )
      .get(feed.id) as {
      id: string;
      title: string;
      url: string;
      author: string;
      content: string;
      categories: string;
    };
    expect(article.title).toBe('Database outage on db-01');
    expect(article.url).toBe('https://status.example.com/incidents/42');
    expect(article.author).toBe('Alertmanager');
    expect(article.content).toContain('Primary replication lag');
    expect(article.content).not.toContain('<script>');
    expect(JSON.parse(article.categories)).toEqual(['database', 'critical']);

    // Verify auto-tag rule fired
    const autoTags = testDb.db
      .prepare('SELECT tag FROM article_tags WHERE article_id = ?')
      .all(article.id) as Array<{ tag: string }>;
    expect(autoTags.map((row) => row.tag)).toContain('incident');

    // Repeat push deduplicates cleanly
    const repeatRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(repeatRes.status).toBe(200);
    const repeatJson = (await repeatRes.json()) as {
      articlesNew: number;
      deduplicated: boolean;
    };
    expect(repeatJson.articlesNew).toBe(0);
    expect(repeatJson.deduplicated).toBe(true);

    // Block rule hides matching push via unified filter rules pipeline
    const blockedRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Routine noise check',
            content_text: 'Ignore me',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(blockedRes.status).toBe(201);
    const blockedRow = testDb.db
      .prepare('SELECT hidden FROM articles WHERE feed_id = ? AND title = ?')
      .get(feed.id, 'Routine noise check') as { hidden: number };
    expect(blockedRow.hidden).toBe(1);
  });

  it('rejects invalid/malformed tokens with 401, paused feeds with 409, unsafe URLs with 400, and oversized payloads with 413', async () => {
    const { secret: unknownSecret } = generateWebhookIngestToken();
    for (const badToken of ['', 'not-a-valid-token', unknownSecret]) {
      const res = await postWebhookIngest({
        params: { token: badToken },
        request: new Request(
          `http://localhost:5173/api/ingest/webhook/${badToken}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Hello' }),
          },
        ),
      } as Parameters<typeof postWebhookIngest>[0]);
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    }

    // Create a webhook feed
    const createReq = new Request('http://localhost:5173/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_type: 'webhook', title: 'Security Test' }),
    });
    const createRes = await postFeeds({
      request: createReq,
      locals: makeAuthLocals(),
      url: new URL(createReq.url),
    } as Parameters<typeof postFeeds>[0]);
    const { feed, webhookToken } = (await createRes.json()) as {
      feed: { id: string };
      webhookToken: string;
    };

    // Unsafe URL scheme rejected with 400
    const badUrlRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'XSS link',
            url: 'javascript:alert(1)',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(badUrlRes.status).toBe(400);

    // Oversized body rejected with 413
    const hugeBody = JSON.stringify({
      title: 'Too big',
      content_text: 'x'.repeat(MAX_WEBHOOK_INGEST_BODY_BYTES + 1024),
    });
    const oversizedRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: hugeBody,
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(oversizedRes.status).toBe(413);

    // Pause the feed -> 409 and no article inserted
    const pauseRes = await patchFeedById({
      params: { id: feed.id },
      request: new Request(`http://localhost:5173/api/feeds/${feed.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }),
      locals: makeAuthLocals(),
    } as Parameters<typeof patchFeedById>[0]);
    expect(pauseRes.status).toBe(200);

    const pausedRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Should not insert' }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(pausedRes.status).toBe(409);
    const count = testDb.db
      .prepare('SELECT COUNT(*) AS c FROM articles WHERE feed_id = ?')
      .get(feed.id) as { c: number };
    expect(count.c).toBe(0);
  });

  it('rotates ingest token immediately while preserving articles and rules', async () => {
    const createReq = new Request('http://localhost:5173/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_type: 'webhook', title: 'Rotation Test' }),
    });
    const createRes = await postFeeds({
      request: createReq,
      locals: makeAuthLocals(),
      url: new URL(createReq.url),
    } as Parameters<typeof postFeeds>[0]);
    const { feed, webhookToken: oldToken } = (await createRes.json()) as {
      feed: { id: string };
      webhookToken: string;
    };

    // Push an article with old token
    const firstPush = await postWebhookIngest({
      params: { token: oldToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${oldToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Before rotation',
            content_text: 'Saved safely',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(firstPush.status).toBe(201);

    // Rotate token
    const rotateReq = new Request(
      `http://localhost:5173/api/feeds/${feed.id}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rotate_webhook_token' }),
      },
    );
    const rotateRes = await postFeedById({
      params: { id: feed.id },
      request: rotateReq,
      locals: makeAuthLocals(),
      url: new URL(rotateReq.url),
    } as Parameters<typeof postFeedById>[0]);
    expect(rotateRes.status).toBe(200);
    expect(rotateRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(rotateRes.headers.get('Referrer-Policy')).toBe('no-referrer');
    const rotated = (await rotateRes.json()) as {
      feed: Record<string, unknown>;
      webhookToken: string;
    };
    expect(rotated.webhookToken).not.toBe(oldToken);
    expect(rotated.feed.webhook_token_hash).toBeUndefined();

    // Old token immediately fails with 401
    expect(findWebhookFeedByToken(oldToken)).toBeNull();
    const oldPush = await postWebhookIngest({
      params: { token: oldToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${oldToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Should fail' }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(oldPush.status).toBe(401);

    // New token succeeds and existing article remains intact
    const newPush = await postWebhookIngest({
      params: { token: rotated.webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${rotated.webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'After rotation',
            content_text: 'Works with new token',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(newPush.status).toBe(201);

    const titles = (
      testDb.db
        .prepare('SELECT title FROM articles WHERE feed_id = ? ORDER BY title')
        .all(feed.id) as Array<{ title: string }>
    ).map((r) => r.title);
    expect(titles).toEqual(['After rotation', 'Before rotation']);
  });

  it('excludes webhook feeds from polling, Refresh All, single-feed refresh, and OPML export', async () => {
    const createReq = new Request('http://localhost:5173/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_type: 'webhook',
        title: 'Push Only Feed',
        category: 'Alerts',
      }),
    });
    const createRes = await postFeeds({
      request: createReq,
      locals: makeAuthLocals(),
      url: new URL(createReq.url),
    } as Parameters<typeof postFeeds>[0]);
    const { feed } = (await createRes.json()) as { feed: { id: string } };

    // Background polling skips webhook feeds
    expect(getPollableFeeds().some((f) => f.id === feed.id)).toBe(false);

    // Refresh All skips webhook feeds
    const refreshAll = dispatchAllFeedsRefresh({ force: true });
    expect(refreshAll.queued).toBe(0);
    expect(refreshAll.jobs).toHaveLength(0);

    // Single-feed manual refresh skips webhook feeds with 409
    const singleRefreshRes = await refreshFeedById({
      params: { id: feed.id },
      request: new Request(
        `http://localhost:5173/api/feeds/${feed.id}/refresh`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
      locals: makeAuthLocals(),
    } as Parameters<typeof refreshFeedById>[0]);
    expect(singleRefreshRes.status).toBe(409);
    const singleRefreshJson = (await singleRefreshRes.json()) as {
      skipped: boolean;
      reason: string;
    };
    expect(singleRefreshJson.skipped).toBe(true);
    expect(singleRefreshJson.reason).toBe('webhook_feed');

    // OPML export excludes webhook feeds
    const opml = exportOpml({ status: 'all' });
    expect(opml).not.toContain('Push Only Feed');
    expect(opml).not.toContain(WEBHOOK_FEED_URL_PREFIX);
  });

  it('exempts /api/ingest/webhook/[token] from session/CSRF in hooks while keeping read tokens read-only', async () => {
    // 1. Webhook ingest route bypasses session/CSRF checks in hooks.server.ts
    let resolvedCalled = false;
    const webhookEvent = {
      request: new Request(
        'http://localhost:5173/api/ingest/webhook/fmm_wh_exampletoken123',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Hook test' }),
        },
      ),
      url: new URL(
        'http://localhost:5173/api/ingest/webhook/fmm_wh_exampletoken123',
      ),
      cookies: {
        get: () => undefined,
        set: () => {},
        delete: () => {},
        serialize: () => '',
      },
      locals: {},
    };
    const webhookRes = await handle({
      event: webhookEvent as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => {
        resolvedCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      },
    });
    expect(resolvedCalled).toBe(true);
    expect(webhookRes.status).toBe(201);
    expect(webhookRes.headers.get('set-cookie')).toBeNull();

    // 2. Read tokens remain strictly read-only on mutating requests
    const { secret: readTokenSecret } = createReadToken({
      name: 'CI Reader',
      scope: 'api',
    });
    const readTokenEvent = {
      request: new Request('http://localhost:5173/api/feeds', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${readTokenSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ source_type: 'webhook', title: 'Blocked' }),
      }),
      url: new URL('http://localhost:5173/api/feeds'),
      cookies: {
        get: () => undefined,
        set: () => {},
        delete: () => {},
        serialize: () => '',
      },
      locals: {},
    };
    const readTokenRes = await handle({
      event: readTokenEvent as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => new Response('should not reach'),
    });
    expect(readTokenRes.status).toBe(403);
  });

  it('wakes the worker when webhook ingest queues ai_process or article_crawl jobs and skips wakeups on no-ops or blocked items', async () => {
    const createReq = new Request('http://localhost:5173/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_type: 'webhook',
        title: 'Wakeup Test Feed',
      }),
    });
    const createRes = await postFeeds({
      request: createReq,
      locals: makeAuthLocals(),
      url: new URL(createReq.url),
    } as Parameters<typeof postFeeds>[0]);
    const { feed, webhookToken } = (await createRes.json()) as {
      feed: { id: string };
      webhookToken: string;
    };

    testDb.db
      .prepare('UPDATE feeds SET block_rules = ? WHERE id = ?')
      .run('title:blocked', feed.id);

    // Without AI or full-text crawl configured, a pushed article queues zero jobs -> no wakePoller
    pollerMocks.wakePoller.mockClear();
    const noJobsRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Plain item without background jobs',
            url: 'https://status.example.com/events/plain-1',
            content_text: 'No AI and no full-text crawl enabled.',
            guid: 'plain-1',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(noJobsRes.status).toBe(201);
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();

    // Configure an enabled AI provider so visible webhook pushes enqueue ai_process
    const now = Date.now();
    const encryptedKey = encrypt('test-ai-api-key');
    testDb.db
      .prepare(
        `INSERT INTO provider_configs (
           id, provider_id, model_id, api_key_encrypted, api_key_nonce,
           enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        'provider-webhook-test',
        'openai',
        'gpt-4o-mini',
        encryptedKey.encrypted,
        encryptedKey.nonce,
        now,
        now,
      );

    // 1. New visible item enqueues ai_process -> calls wakePoller
    const aiPayload = {
      title: 'Incident requiring AI triage',
      url: 'https://status.example.com/events/ai-1',
      content_text: 'High error rate observed on checkout service.',
      guid: 'ai-1',
    };
    pollerMocks.wakePoller.mockClear();
    const aiPushRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(aiPayload),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(aiPushRes.status).toBe(201);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
    const aiJobCount = testDb.db
      .prepare(
        "SELECT COUNT(*) AS c FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .get() as { c: number };
    expect(aiJobCount.c).toBe(1);

    // 2. Deduplicated repeat push queues zero new jobs -> skips wakePoller
    pollerMocks.wakePoller.mockClear();
    const dedupRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(aiPayload),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(dedupRes.status).toBe(200);
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();

    // 2b. Deduplicated push that updates an existing article and queues a re-score -> calls wakePoller
    testDb.db
      .prepare(
        "UPDATE jobs SET status = 'completed', completed_at = ? WHERE type = 'ai_process'",
      )
      .run(now);
    pollerMocks.wakePoller.mockClear();
    const dedupUpdateRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...aiPayload,
            content_text:
              'High error rate observed on checkout service. Root cause identified as connection pool exhaustion.',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(dedupUpdateRes.status).toBe(200);
    const dedupUpdateJson = (await dedupUpdateRes.json()) as {
      deduplicated: boolean;
    };
    expect(dedupUpdateJson.deduplicated).toBe(true);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    // 3. Rule-blocked item queues zero jobs -> skips wakePoller
    pollerMocks.wakePoller.mockClear();
    const blockedRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'This is blocked noise',
            url: 'https://status.example.com/events/blocked-1',
            content_text: 'Should be hidden by block_rules.',
            guid: 'blocked-1',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(blockedRes.status).toBe(201);
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();

    // 4. Webhook feed with fetch_full_text=1 enqueues article_crawl -> calls wakePoller
    testDb.db.prepare('DELETE FROM provider_configs').run();
    testDb.db
      .prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?')
      .run(feed.id);

    pollerMocks.wakePoller.mockClear();
    const crawlPushRes = await postWebhookIngest({
      params: { token: webhookToken },
      request: new Request(
        `http://localhost:5173/api/ingest/webhook/${webhookToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Stub item needing full text crawl',
            url: 'https://status.example.com/events/crawl-1',
            summary: 'Short stub summary.',
            guid: 'crawl-1',
          }),
        },
      ),
    } as Parameters<typeof postWebhookIngest>[0]);
    expect(crawlPushRes.status).toBe(201);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
    const crawlJobCount = testDb.db
      .prepare(
        "SELECT COUNT(*) AS c FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .get() as { c: number };
    expect(crawlJobCount.c).toBe(1);

    // 5. No feed_fetch jobs were ever queued for the webhook feed
    const fetchJobCount = testDb.db
      .prepare("SELECT COUNT(*) AS c FROM jobs WHERE type = 'feed_fetch'")
      .get() as { c: number };
    expect(fetchJobCount.c).toBe(0);
    expect(pollerMocks.scheduleNextPoll).not.toHaveBeenCalled();
  });

  it('keeps webhook feeds healthy past 30 minutes and selects dormant webhook feeds via batch statusFilter', async () => {
    const createWebhookFeed = async (title: string) => {
      const req = new Request('http://localhost:5173/api/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_type: 'webhook', title }),
      });
      const res = await postFeeds({
        request: req,
        locals: makeAuthLocals(),
        url: new URL(req.url),
      } as Parameters<typeof postFeeds>[0]);
      expect(res.status).toBe(201);
      return (await res.json()) as {
        feed: { id: string };
        webhookToken: string;
      };
    };

    const active = await createWebhookFeed('Active Webhook');
    const emptyOld = await createWebhookFeed('Empty 31d Webhook');
    const inactiveOld = await createWebhookFeed('Inactive 95d Webhook');

    // Newly created webhook feed starts as 'never', never stale, no nextDueAt
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    expect(getFeedHealth(active.feed.id, now)).toMatchObject({
      status: 'never',
      stale: false,
      dormant: false,
      nextDueAt: null,
    });
    expect(
      getAllFeedHealth(now).find((entry) => entry.feedId === active.feed.id),
    ).toMatchObject({
      status: 'never',
      stale: false,
      dormant: false,
      nextDueAt: null,
    });

    // Push items to active and inactiveOld feeds
    for (const target of [active, inactiveOld]) {
      const pushRes = await postWebhookIngest({
        params: { token: target.webhookToken },
        request: new Request(
          `http://localhost:5173/api/ingest/webhook/${target.webhookToken}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `Event for ${target.feed.id}`,
              content_text: 'Push payload',
            }),
          },
        ),
      } as Parameters<typeof postWebhookIngest>[0]);
      expect(pushRes.status).toBe(201);
    }

    // 31 minutes after push -> still healthy, not stale
    const thirtyOneMinsLater = now + 31 * 60_000;
    expect(getFeedHealth(active.feed.id, thirtyOneMinsLater)).toMatchObject({
      status: 'healthy',
      stale: false,
      dormant: false,
      quietBackoffMultiplier: 1,
      nextDueAt: null,
    });
    expect(
      getAllFeedHealth(thirtyOneMinsLater).find(
        (entry) => entry.feedId === active.feed.id,
      ),
    ).toMatchObject({
      status: 'healthy',
      stale: false,
      dormant: false,
      quietBackoffMultiplier: 1,
      nextDueAt: null,
    });

    // Age emptyOld to 31 days (never pushed) and inactiveOld to 95 days since last item
    testDb.db
      .prepare('UPDATE feeds SET created_at = ? WHERE id = ?')
      .run(now - 31 * dayMs, emptyOld.feed.id);
    testDb.db
      .prepare(
        'UPDATE feeds SET created_at = ?, last_fetch_at = ? WHERE id = ?',
      )
      .run(now - 120 * dayMs, now - 95 * dayMs, inactiveOld.feed.id);
    testDb.db
      .prepare(
        'UPDATE feed_fetch_logs SET started_at = ?, completed_at = ?, created_at = ? WHERE feed_id = ?',
      )
      .run(
        now - 95 * dayMs,
        now - 95 * dayMs,
        now - 95 * dayMs,
        inactiveOld.feed.id,
      );
    testDb.db
      .prepare(
        'UPDATE articles SET published_at = ?, fetched_at = ?, created_at = ?, updated_at = ? WHERE feed_id = ?',
      )
      .run(
        now - 95 * dayMs,
        now - 95 * dayMs,
        now - 95 * dayMs,
        now - 95 * dayMs,
        inactiveOld.feed.id,
      );

    expect(getFeedHealth(emptyOld.feed.id, now)).toMatchObject({
      status: 'dormant',
      dormant: true,
      stale: false,
      nextDueAt: null,
    });
    expect(getFeedHealth(inactiveOld.feed.id, now)).toMatchObject({
      status: 'dormant',
      dormant: true,
      stale: false,
      nextDueAt: null,
    });

    // Manual refresh still returns 409 with non-stale dormant health
    const refreshRes = await refreshFeedById({
      params: { id: inactiveOld.feed.id },
      request: new Request(
        `http://localhost:5173/api/feeds/${inactiveOld.feed.id}/refresh`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
      locals: makeAuthLocals(),
    } as Parameters<typeof refreshFeedById>[0]);
    expect(refreshRes.status).toBe(409);
    const refreshJson = (await refreshRes.json()) as {
      health: {
        status: string;
        stale: boolean;
        dormant: boolean;
        nextDueAt: number | null;
      };
    };
    expect(refreshJson.health).toMatchObject({
      status: 'dormant',
      dormant: true,
      stale: false,
      nextDueAt: null,
    });

    // POST /api/feeds/batch with statusFilter: 'dormant' selects dormant webhook feeds only
    const batchRes = await batchFeeds({
      request: new Request('http://localhost:5173/api/feeds/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'disable',
          statusFilter: 'dormant',
        }),
      }),
      locals: makeAuthLocals(),
    } as Parameters<typeof batchFeeds>[0]);
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as {
      success: boolean;
      updated: number;
    };
    expect(batchJson.success).toBe(true);
    expect(batchJson.updated).toBe(2);

    const enabledById = new Map(
      (
        testDb.db.prepare('SELECT id, enabled FROM feeds').all() as Array<{
          id: string;
          enabled: number;
        }>
      ).map((row) => [row.id, row.enabled]),
    );
    expect(enabledById.get(active.feed.id)).toBe(1);
    expect(enabledById.get(emptyOld.feed.id)).toBe(0);
    expect(enabledById.get(inactiveOld.feed.id)).toBe(0);
  });
});
