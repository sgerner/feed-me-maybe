import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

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

describe('ranking-freshness index scaling at 20,000 articles and 15,000 interactions', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-freshness-20k-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('keeps getLatestRankingFeedbackTimestamp under 1 ms p50 and refreshRankingAfterFeedback fast at 20,000 articles', async () => {
    const { getLatestRankingFeedbackTimestamp, refreshRankingAfterFeedback } =
      await import('./ranking-freshness');

    const db = getDb();
    const now = Date.now();
    const baseTime = now - 30 * 24 * 60 * 60 * 1000;

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    );
    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content,
        read, read_at, saved, saved_at, hidden, hidden_at,
        cleared_at, rejected, rejected_at, thumbs_down,
        jev_score, heuristic_score, combined_score,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertInteraction = db.prepare(`
      INSERT INTO user_interactions (
        id, article_id, interaction_type, timestamp, metadata
      ) VALUES (?, ?, ?, ?, ?)
    `);
    const types = [
      'open',
      'read',
      'save',
      'hide',
      'thumbs_up',
      'thumbs_down',
      'boost',
      'restore',
      'reading_checkpoint',
    ];

    db.transaction(() => {
      for (let f = 0; f < 20; f += 1) {
        insertFeed.run(
          `rf-feed-${f}`,
          `https://rf-bench.example/feed-${f}.xml`,
          `RF Feed ${f}`,
          'Systems',
          baseTime,
          baseTime,
        );
      }

      for (let i = 0; i < 20_000; i += 1) {
        const ts =
          baseTime + Math.floor((i / 20_000) * 29 * 24 * 60 * 60 * 1000);
        const isUnreadVisible = i % 7 === 0;
        const isRead = isUnreadVisible ? 0 : 1;
        const isHidden = !isUnreadVisible && i % 3 === 0 ? 1 : 0;
        const isCleared = !isUnreadVisible && i % 2 === 0 ? ts + 10 : null;
        const isRejected = !isUnreadVisible && i % 11 === 0 ? 1 : 0;
        const isThumbsDown = !isUnreadVisible && i % 13 === 0 ? 1 : 0;
        const jevScore = i % 5 === 0 ? null : 0.7;
        insertArticle.run(
          `rf-art-${String(i).padStart(5, '0')}`,
          `rf-feed-${i % 20}`,
          `rf-guid-${i}`,
          `https://rf-bench.example/articles/${i}`,
          `Benchmark Headline ${i}`,
          'Short summary for ranking freshness scaling verification.',
          '<p>Article content paragraph.</p>',
          isRead,
          isRead ? ts + 1 : null,
          0,
          null,
          isHidden,
          isHidden ? ts + 2 : null,
          isCleared,
          isRejected,
          isRejected ? ts + 3 : null,
          isThumbsDown,
          jevScore,
          50,
          jevScore !== null ? 62 : null,
          ts,
          ts,
          ts,
          ts,
        );
      }

      for (let i = 0; i < 15_000; i += 1) {
        const ts = baseTime + i * 1_000;
        insertInteraction.run(
          `rf-ui-${i}`,
          `rf-art-${String(i % 20_000).padStart(5, '0')}`,
          types[i % types.length],
          ts,
          i % 4 === 0
            ? '{"auto":true,"reason":"hide_on_open"}'
            : '{"operation_id":"rf-bench"}',
        );
      }
    })();

    db.exec('ANALYZE');

    // Warm up prepared statements
    const expectedTs = getLatestRankingFeedbackTimestamp(db);
    expect(expectedTs).not.toBeNull();
    refreshRankingAfterFeedback({
      articleIds: ['rf-art-00000'],
      type: 'read',
      interactionAlreadyRecorded: true,
      wakePoller: false,
    });

    // 1. getLatestRankingFeedbackTimestamp should use idx_user_interactions_manual_watermark (< 1 ms p50)
    const tsSamples: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      const t0 = nowMs();
      const ts = getLatestRankingFeedbackTimestamp(db);
      tsSamples.push(nowMs() - t0);
      expect(ts).toBeGreaterThanOrEqual(expectedTs!);
    }
    expect(percentile50(tsSamples)).toBeLessThan(1);

    // 2. refreshRankingAfterFeedback (which runs getFeedbackTargets) should stay well under 25 ms p50
    const refreshSamples: number[] = [];
    for (let i = 1; i <= 15; i += 1) {
      const targetId = `rf-art-${String(i * 7).padStart(5, '0')}`;
      const t0 = nowMs();
      const res = refreshRankingAfterFeedback({
        articleIds: [targetId],
        type: 'read',
        interactionAlreadyRecorded: true,
        wakePoller: false,
      });
      refreshSamples.push(nowMs() - t0);
      expect(res.refreshedArticleIds).toContain(targetId);
    }
    expect(percentile50(refreshSamples)).toBeLessThan(25);
  });
});
