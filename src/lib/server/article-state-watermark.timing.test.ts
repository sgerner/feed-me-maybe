import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  OFFLINE_PROTOCOL_HEADER,
  OFFLINE_PROTOCOL_VERSION,
} from '#lib/server/auth/csrf.ts';

vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));

function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function percentile50(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

describe('20,000-article watermark index scaling', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-watermark-20k-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('keeps getServerStateWatermark under 1 ms p50, /saved load under 5 ms p50, and mutations free of scan overhead at 20,000 articles', async () => {
    const { applyArticleState, getServerStateWatermark } =
      await import('./article-state');
    const { load: loadSavedPage } =
      await import('../../routes/saved/+page.server');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');

    const db = getDb();
    const baseTime = 1_720_000_000_000;
    const bodyHtml = `<article><p>${'Reader archive benchmark paragraph content. '.repeat(24)}</p></article>`;

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    );
    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content,
        read, read_at, saved, saved_at, hidden, hidden_at,
        cleared_at, rejected, rejected_at,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertHistory = db.prepare(`
      INSERT INTO article_state_history (
        id, operation_id, idempotency_key, article_id, action,
        before_state, after_state, created_at, undone_at
      ) VALUES (?, ?, ?, ?, ?, '{}', '{}', ?, ?)
    `);
    const insertInteraction = db.prepare(`
      INSERT INTO user_interactions (
        id, article_id, interaction_type, timestamp, metadata
      ) VALUES (?, ?, ?, ?, ?)
    `);

    db.transaction(() => {
      for (let f = 0; f < 20; f += 1) {
        insertFeed.run(
          `bench-feed-${f}`,
          `https://bench.example/feed-${f}.xml`,
          `Bench Feed ${f}`,
          'Systems',
          baseTime,
          baseTime,
        );
      }

      for (let i = 0; i < 20_000; i += 1) {
        const ts = baseTime + i * 10;
        const isSaved = i % 100 === 0 ? 1 : 0;
        const isRead = !isSaved && i % 4 === 0 ? 1 : 0;
        const isCleared = isRead && i % 8 === 0;
        const isRejected = !isSaved && i % 50 === 1 ? 1 : 0;
        const id = `bench-art-${i}`;
        insertArticle.run(
          id,
          `bench-feed-${i % 20}`,
          `guid-${i}`,
          `https://bench.example/articles/${i}`,
          `Benchmark Headline ${i}`,
          'Short summary for archive scaling verification.',
          bodyHtml,
          isRead,
          isRead ? ts + 1 : null,
          isSaved,
          isSaved ? ts + 2 : null,
          isCleared || isRejected ? 1 : 0,
          isCleared || isRejected ? ts + 3 : null,
          isCleared ? ts + 4 : null,
          isRejected,
          isRejected ? ts + 5 : null,
          ts,
          ts,
          ts,
          ts,
        );

        if (i % 2 === 0) {
          insertHistory.run(
            `bench-hist-${i}`,
            `bench-op-${i}`,
            `bench-key-${i}`,
            id,
            isSaved ? 'save' : 'read',
            ts + 6,
            i % 20 === 0 ? ts + 7 : null,
          );
          insertInteraction.run(
            `bench-ui-${i}`,
            id,
            isSaved ? 'save' : 'read',
            ts + 8,
            i % 6 === 0
              ? '{"auto":true,"reason":"hide_on_open"}'
              : '{"operation_id":"bench"}',
          );
        }
      }
    })();

    db.exec('ANALYZE');

    // Warm up prepared statement cache
    const initialWatermark = getServerStateWatermark();
    expect(initialWatermark).toBeGreaterThan(baseTime);
    await loadSavedPage({
      locals: { sessionId: 'bench-sess' },
      url: new URL('http://localhost/saved'),
    } as never);

    // 1. Benchmark getServerStateWatermark() p50 < 1 ms at 20,000 articles
    const watermarkSamples: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      const start = nowMs();
      const wm = getServerStateWatermark();
      watermarkSamples.push(nowMs() - start);
      expect(wm).toBe(initialWatermark);
    }
    const watermarkP50 = percentile50(watermarkSamples);
    expect(watermarkP50).toBeLessThan(1);

    // 2. Benchmark /saved SSR load p50 < 5 ms at 20,000 articles (200 saved bookmarks)
    const savedLoadSamples: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const start = nowMs();
      const pageData = (await loadSavedPage({
        locals: { sessionId: 'bench-sess' },
        url: new URL('http://localhost/saved'),
      } as never)) as {
        articles: Array<{ id: string }>;
        totalArticles: number;
        serverStateAt: number;
      };
      savedLoadSamples.push(nowMs() - start);
      expect(pageData.totalArticles).toBe(200);
      expect(pageData.articles).toHaveLength(25);
      expect(pageData.serverStateAt).toBe(initialWatermark);
    }
    const savedLoadP50 = percentile50(savedLoadSamples);
    expect(savedLoadP50).toBeLessThan(5);

    // 3. Verify mutations via applyArticleState, POST /api/article-state, and POST /api/interactions return atomic watermarks quickly
    const directMutation = applyArticleState({
      articleIds: ['bench-art-3'],
      action: 'read',
      idempotencyKey: 'bench-mut-direct',
    });
    expect(directMutation.previousServerStateAt).toBe(initialWatermark);
    expect(directMutation.serverStateAt).toBeGreaterThanOrEqual(
      directMutation.previousServerStateAt,
    );

    const apiStateSamples: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const targetId = `bench-art-${i * 4 + 1}`;
      const start = nowMs();
      const res = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: [targetId],
            action: 'read',
            idempotencyKey: `bench-api-state-${i}`,
          }),
        }),
        locals: { sessionId: 'bench-sess' },
      } as never);
      apiStateSamples.push(nowMs() - start);
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        previousServerStateAt: number;
        serverStateAt: number;
      };
      expect(payload.serverStateAt).toBeGreaterThanOrEqual(
        payload.previousServerStateAt,
      );
    }
    // Eliminates the 321.77 ms two-scan watermark overhead (remaining time is out-of-scope cohort ranking refresh)
    expect(percentile50(apiStateSamples)).toBeLessThan(100);

    // Idempotent replay bypasses cohort ranking refresh and proves route + existingMutation watermark lookup is < 5 ms p50
    const apiStateReplaySamples: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const targetId = `bench-art-${i * 4 + 1}`;
      const start = nowMs();
      const res = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: [targetId],
            action: 'read',
            idempotencyKey: `bench-api-state-${i}`,
          }),
        }),
        locals: { sessionId: 'bench-sess' },
      } as never);
      apiStateReplaySamples.push(nowMs() - start);
      expect(res.status).toBe(200);
    }
    expect(percentile50(apiStateReplaySamples)).toBeLessThan(5);

    const offlineReplaySamples: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const targetId = `bench-art-${i * 4 + 2}`;
      const start = nowMs();
      const res = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': `bench-offline-${i}`,
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            articleId: targetId,
            type: 'read',
          }),
        }),
        locals: { sessionId: 'bench-sess' },
      } as never);
      offlineReplaySamples.push(nowMs() - start);
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        previousServerStateAt: number;
        serverStateAt: number;
      };
      expect(payload.serverStateAt).toBeGreaterThanOrEqual(
        payload.previousServerStateAt,
      );
    }
    expect(percentile50(offlineReplaySamples)).toBeLessThan(100);

    const offlineIdempotentSamples: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const targetId = `bench-art-${i * 4 + 2}`;
      const start = nowMs();
      const res = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': `bench-offline-${i}`,
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            articleId: targetId,
            type: 'read',
          }),
        }),
        locals: { sessionId: 'bench-sess' },
      } as never);
      offlineIdempotentSamples.push(nowMs() - start);
      expect(res.status).toBe(200);
    }
    expect(percentile50(offlineIdempotentSamples)).toBeLessThan(5);
  });
});
