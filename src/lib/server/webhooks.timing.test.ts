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
import { applyArticleState } from './article-state';
import { getDb } from './db';
import { createTestDb, type TestDbHandle } from './db/test-db';
import { commitFetchedFeedResult } from './feed/ingester';
import { runDueJobs, WEBHOOK_DELIVER_JOB_TYPE } from './feed/job-queue';
import * as webhooksMod from './webhooks';
import { createWebhook, getWebhooks } from './webhooks';

function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

async function drainSpyPromises(spy: {
  mock: { results: Array<{ type: string; value?: unknown }> };
  mockClear: () => unknown;
}): Promise<void> {
  const pending = spy.mock.results
    .filter((res) => res.type === 'return')
    .map((res) => Promise.resolve(res.value));
  spy.mockClear();
  await Promise.all(pending);
}

describe('Webhooks 10,000-delivery latency benchmarks', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-webhooks-timing-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('OK', { status: 200 })),
    );
  });

  afterEach(async () => {
    await runDueJobs({ maxJobs: 10_000, types: [WEBHOOK_DELIVER_JOB_TYPE] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('keeps 200-article applyArticleState, 50-article commitFetchedFeedResult (< 150 ms), and getWebhooks (< 15 ms) fast at 10,000 deliveries across 5 webhooks', async () => {
    const db = getDb();
    const baseNow = 1_700_500_000_000;
    const hookIds: string[] = [];

    for (let h = 0; h < 5; h++) {
      const id = await createWebhook(
        `Perf Hook ${h + 1}`,
        `https://1.1.1.${h + 1}/perf`,
        ['article.read', 'article.saved', 'article.ingested'],
        `perf-secret-${h}`,
      );
      hookIds.push(id);
    }

    db.prepare(
      `INSERT INTO feeds (id, title, url, site_url, enabled, created_at, updated_at)
         VALUES ('perf-feed', 'Perf Feed', 'https://example.com/perf.xml', 'https://example.com', 1, ?, ?)`,
    ).run(baseNow, baseNow);

    // ~15 KB HTML payload per delivery -> ~3-4 SQLite overflow pages per row (~30,000+ overflow pages across 10k rows)
    const heavyHtml =
      '<article><p>' +
      'The quick brown fox jumps over the lazy dog. '.repeat(320) +
      '</p></article>';
    const historicalPayload = JSON.stringify({
      type: 'article.saved',
      timestamp: baseNow,
      payload: {
        article: {
          id: 'hist-art',
          title: 'Historical Retained Delivery',
          url: 'https://example.com/historical',
          content: heavyHtml,
        },
      },
    });

    const trials = 3;
    const articlesPerStateBatch = 200;

    db.transaction(() => {
      const insertDelivery = db.prepare(
        `INSERT INTO webhook_deliveries (
            id, webhook_id, job_id, event_type, payload, status,
            attempts, max_attempts, response_status, duration_ms,
            error_message, next_retry_at, completed_at, created_at, updated_at
          ) VALUES (?, ?, NULL, 'article.saved', ?, ?, 1, 5, ?, 18, ?, NULL, ?, ?, ?)`,
      );
      for (let i = 0; i < 10_000; i++) {
        const hookId = hookIds[i % 5];
        const status =
          i % 400 === 0 ? 'failed' : i % 300 === 1 ? 'retrying' : 'delivered';
        const ts = baseNow + i;
        insertDelivery.run(
          `hist-del-${i}`,
          hookId,
          historicalPayload,
          status,
          status === 'delivered' ? 200 : 502,
          status === 'delivered' ? '' : 'Upstream error',
          status === 'delivered' ? ts : null,
          ts,
          ts,
        );
      }

      const insertArticle = db.prepare(
        `INSERT INTO articles (
            id, feed_id, guid, title, url, author, summary, content,
            published_at, fetched_at, read, saved, hidden, state_version,
            created_at, updated_at
          ) VALUES (?, 'perf-feed', ?, ?, ?, 'Author', 'Summary', '<p>Short body</p>', ?, ?, 0, 0, 0, 1, ?, ?)`,
      );
      for (let t = 0; t <= trials; t++) {
        for (let a = 0; a < articlesPerStateBatch; a++) {
          const id = `state-art-${t}-${a}`;
          insertArticle.run(
            id,
            `guid-${id}`,
            `Article ${t}-${a}`,
            `https://example.com/${id}`,
            baseNow + a,
            baseNow + a,
            baseNow + a,
            baseNow + a,
          );
        }
      }
    }).immediate();

    db.exec('ANALYZE');

    const dispatchBatchSpy = vi.spyOn(
      webhooksMod,
      'dispatchWebhookEventsBatch',
    );

    // Warm up prepared statement caches once and settle background delivery promises
    getWebhooks();
    const warmupIds = Array.from(
      { length: articlesPerStateBatch },
      (_, a) => `state-art-0-${a}`,
    );
    applyArticleState({
      articleIds: warmupIds,
      action: 'read',
      idempotencyKey: 'perf-warmup-read',
    });
    await drainSpyPromises(dispatchBatchSpy);

    // 1. Benchmark getWebhooks() at >= 10,000 retained deliveries across 5 webhooks
    const getWebhooksSamples: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = nowMs();
      const result = getWebhooks();
      getWebhooksSamples.push(nowMs() - t0);
      expect(result).toHaveLength(5);
      expect(result[0].deliveries).toHaveLength(15);
    }
    const getWebhooksMedianMs = median(getWebhooksSamples);
    expect(getWebhooksMedianMs).toBeLessThan(15);

    // 2. Benchmark 200-article applyArticleState batch enqueue across 5 webhooks (1,000 deliveries/batch)
    const stateSamples: number[] = [];
    for (let t = 1; t <= trials; t++) {
      const batchIds = Array.from(
        { length: articlesPerStateBatch },
        (_, a) => `state-art-${t}-${a}`,
      );
      const beforeCount = db
        .prepare('SELECT COUNT(*) FROM webhook_deliveries')
        .pluck()
        .get() as number;

      const t0 = nowMs();
      const res = applyArticleState({
        articleIds: batchIds,
        action: 'read',
        idempotencyKey: `perf-read-batch-${t}`,
      });
      const elapsedMs = nowMs() - t0;
      stateSamples.push(elapsedMs);

      expect(res.changes).toHaveLength(articlesPerStateBatch);
      const afterCount = db
        .prepare('SELECT COUNT(*) FROM webhook_deliveries')
        .pluck()
        .get() as number;
      expect(afterCount - beforeCount).toBe(articlesPerStateBatch * 5);
      expect(dispatchBatchSpy).toHaveBeenCalledTimes(1);

      await drainSpyPromises(dispatchBatchSpy);
    }
    const applyArticleStateMedianMs = median(stateSamples);
    expect(applyArticleStateMedianMs).toBeLessThan(150);

    // 3. Benchmark 50-article commitFetchedFeedResult batch enqueue across 5 webhooks (250 deliveries/batch)
    const ingestSamples: number[] = [];
    for (let t = 1; t <= trials; t++) {
      const items = Array.from({ length: 50 }, (_, a) => ({
        guid: `ingest-guid-${t}-${a}`,
        title: `Ingested Perf ${t}-${a}`,
        url: `https://example.com/ingest/${t}/${a}`,
        summary: 'Summary text',
        content: '<p>Ingested content paragraph</p>',
        categories: [],
        publishedAt: new Date(baseNow + 100_000 + t * 100 + a),
      }));
      const beforeCount = db
        .prepare('SELECT COUNT(*) FROM webhook_deliveries')
        .pluck()
        .get() as number;

      const t0 = nowMs();
      const ingestRes = commitFetchedFeedResult({
        feedId: 'perf-feed',
        now: baseNow + 200_000 + t * 1_000,
        fetchResult: {
          success: true,
          title: 'Perf Feed',
          link: 'https://example.com',
          items,
        },
      });
      const elapsedMs = nowMs() - t0;
      ingestSamples.push(elapsedMs);

      expect(ingestRes.articlesNew).toBe(50);
      const afterCount = db
        .prepare('SELECT COUNT(*) FROM webhook_deliveries')
        .pluck()
        .get() as number;
      expect(afterCount - beforeCount).toBe(50 * 5);
      expect(dispatchBatchSpy).toHaveBeenCalledTimes(1);

      await drainSpyPromises(dispatchBatchSpy);
    }
    const commitFetchedFeedResultMedianMs = median(ingestSamples);
    expect(commitFetchedFeedResultMedianMs).toBeLessThan(150);
  }, 60_000);
});
