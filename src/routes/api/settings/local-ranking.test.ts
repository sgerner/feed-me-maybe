import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  isRankingProviderConfigured,
  processJevArticle,
  scoreArticleWithJev,
} from '#lib/server/ai/jev.ts';
import {
  applyArticleState,
  undoArticleState,
} from '#lib/server/article-state.ts';
import { applyArticleContentUpgrade } from '#lib/server/feed/article-crawl.ts';
import {
  enqueueJevBackfill,
  enqueueJevProcess,
  enqueueJevProcessBatch,
  retryFailedJevJobs,
} from '#lib/server/feed/job-queue.ts';
import { reconcileResumedFeeds } from '#lib/server/feed/resume.ts';
import { getRankingProviderSnapshot } from '#lib/server/ranking-provider.ts';
import {
  flushRankingRefreshQueue,
  refreshRankingAfterGlobalProfileMutation,
} from '#lib/server/ranking-freshness.ts';
import { POST as toggleAi } from '../ai/config/+server';
import { POST as retry } from '../feeds/jev-retry/+server';
import { POST } from './+server';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockResolvedValue([{ address: '8.8.8.8', family: 4 }]),
  },
}));

function event(path: string, body: object) {
  return {
    request: new Request('http://localhost/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    locals: { sessionId: 'test-session' },
  };
}

async function selectProvider(value: string) {
  const response = await POST(
    event('settings', {
      key: 'ranking_provider',
      value,
    }) as Parameters<typeof POST>[0],
  );
  expect(response.status).toBe(200);
  return response.json();
}

describe('Local ranking with both external providers configured', () => {
  let testDb: TestDbHandle;
  let feedId: string;
  let articleId: string;

  beforeEach(() => {
    vi.stubEnv('TYPESAFE_API_KEY', 'test-jev-key');
    vi.stubEnv('SUBQ_API_KEY', 'test-subq-key');
    testDb = createTestDb('feed-me-maybe-local-ranking-');
    feedId = insertTestFeed(testDb.db, { title: 'Technology' });
    articleId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Compiler release',
      heuristicScore: 50,
      jevScore: 0.9,
      combinedScore: 78,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    testDb.cleanup();
  });

  function expectNoExternalWork() {
    const { db } = testDb;
    expect(
      db.prepare("SELECT id FROM jobs WHERE type = 'jev_process'").all(),
    ).toEqual([]);
    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').all(),
    ).toEqual([]);
  }

  it('clears external scores and jobs, preserves metadata and allows switching back independently of AI', async () => {
    const { db } = testDb;
    const now = Date.now();
    db.prepare(
      `INSERT INTO article_ai_metadata
      (id, article_id, analysis_status, summary, ai_relevance_score, quality_score, novelty_score, created_at)
      VALUES ('metadata', ?, 'ready', 'Existing summary', 1, 1, 1, ?)`,
    ).run(articleId, now);
    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
      VALUES ('ai_enabled', 'true', ?), ('provider_cooldown_jev_process', '123', ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, created_at)
      VALUES ('queued', 'jev_process', 'queued', '{}', ?),
             ('active', 'jev_process', 'processing', '{}', ?),
             ('failed', 'jev_process', 'failed', '{}', ?),
             ('analysis', 'ai_process', 'queued', '{}', ?)`,
    ).run(now, now, now, now);
    const setting = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .pluck();
    expect(await selectProvider('local')).toMatchObject({
      success: true,
      changed: true,
      provider: 'local',
      configured: false,
    });
    expect(await selectProvider('local')).toMatchObject({ changed: false });
    expect(getRankingProviderSnapshot()).toEqual({
      provider: 'local',
      revision: 1,
    });
    expect(setting.get('provider_cooldown_jev_process')).toBeUndefined();
    expect(setting.get('ai_enabled')).toBe('true');
    expect(db.prepare('SELECT id FROM jobs').all()).toEqual([
      { id: 'analysis' },
    ]);
    expect(
      db
        .prepare(
          `SELECT a.jev_score, a.heuristic_score, a.combined_score, am.summary
      FROM articles a JOIN article_ai_metadata am ON am.article_id=a.id WHERE a.id=?`,
        )
        .get(articleId),
    ).toEqual({
      jev_score: null,
      heuristic_score: 50,
      combined_score: 70,
      summary: 'Existing summary',
    });
    expectNoExternalWork();

    const paused = await toggleAi(
      event('ai/config', { enabled: false }) as Parameters<typeof toggleAi>[0],
    );
    expect(paused.status).toBe(200);
    expect(setting.get('ranking_provider')).toBe('local');
    expect(await selectProvider('subq')).toMatchObject({
      changed: true,
      configured: true,
    });
    expect(setting.get('ai_enabled')).toBe('false');
    expect(isRankingProviderConfigured()).toBe(true);
    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').all(),
    ).toEqual([{ article_id: articleId }]);
  });

  it('blocks direct requests, backfill and manual retries without a missing-key warning', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await selectProvider('local');
    expect(isRankingProviderConfigured('jev')).toBe(true);
    expect(isRankingProviderConfigured('subq')).toBe(true);
    expect(isRankingProviderConfigured()).toBe(false);
    expect(await scoreArticleWithJev(articleId)).toBeNull();
    expect(await processJevArticle(articleId)).toBeUndefined();
    expect(enqueueJevProcess(articleId)).toBeNull();
    expect(enqueueJevProcessBatch([articleId])).toBe(0);
    expect(enqueueJevBackfill()).toBe(0);
    expect(retryFailedJevJobs()).toBe(0);
    const response = await retry(
      event('feeds/jev-retry', {}) as Parameters<typeof retry>[0],
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('Local ranking');
    expectNoExternalWork();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('updates and undoes personalized scores without queuing external refreshes', async () => {
    const { db } = testDb;
    const related = insertTestArticle(db, {
      feedId,
      title: 'Compiler release',
      heuristicScore: 50,
    });
    await selectProvider('local');
    const score = db
      .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
      .pluck();
    const vote = applyArticleState({
      articleIds: [articleId],
      action: 'thumbs_up',
    });
    expect(score.get(articleId)).toBeGreaterThan(50);
    expect(score.get(related)).toBeGreaterThan(50);
    expectNoExternalWork();
    expect(undoArticleState(vote.operationId).restoredArticleIds).toEqual([
      articleId,
    ]);
    expect(score.get(articleId)).toBe(50);
    expect(score.get(related)).toBe(50);
    expectNoExternalWork();
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(feedId);
    expect(
      applyArticleContentUpgrade(articleId, {
        source: 'background_crawl',
        content:
          '<p>' + 'Complete article about compilers. '.repeat(80) + '</p>',
      }),
    ).toMatchObject({ upgraded: true, queuedWork: false });
    expect(
      reconcileResumedFeeds([feedId], { enqueueFetch: false }).refreshesQueued,
    ).toBe(0);
    refreshRankingAfterGlobalProfileMutation({
      unhiddenArticleIds: [articleId],
    });
    expectNoExternalWork();
  });

  it('finishes local repairs queued before switching off provider work', async () => {
    const { db } = testDb;
    const later = Date.now() + 60_000;
    const insert = db.prepare(
      'INSERT INTO ranking_refresh_queue(article_id, requested_revision, heuristic_revision, not_before, created_at) VALUES (?, 0, ?, ?, ?)',
    );
    const ready = insertTestArticle(db, {
      feedId,
      title: 'Already scored',
      heuristicScore: 50,
    });
    insert.run(ready, 0, later, Date.now());
    insert.run(articleId, null, later, Date.now());
    db.prepare('UPDATE articles SET heuristic_score = 7 WHERE id = ?').run(
      articleId,
    );
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No external requests'));
    await selectProvider('local');
    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').all(),
    ).toEqual([{ article_id: articleId }]);
    await flushRankingRefreshQueue();
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .pluck()
        .get(articleId),
    ).toBe(50);
    expectNoExternalWork();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([200, 429])(
    'does not retry an already replaced score when the previous provider selection returns HTTP %i',
    async (status) => {
      const { db } = testDb;
      const pending = Promise.withResolvers<Response>();
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(
          Response.json({ answers: { would_open: { noul: 0.65 } } }),
        );
      const late = scoreArticleWithJev(articleId);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await selectProvider('local');
      await selectProvider('jev');
      expect(await scoreArticleWithJev(articleId)).toBe(0.65);
      expectNoExternalWork();
      pending.resolve(
        Response.json(
          status === 200
            ? { answers: { would_open: { noul: 0.95 } } }
            : { error: 'Rate limited' },
          { status },
        ),
      );
      expect(await late).toBeNull();
      expectNoExternalWork();
      expect(
        db
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .pluck()
          .get(articleId),
      ).toBe(0.65);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([200, 429])(
    'discards a late HTTP %i response without restoring external work',
    async (status) => {
      const { db } = testDb;
      const pending = Promise.withResolvers<Response>();
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockReturnValue(pending.promise);
      const result = processJevArticle(articleId);
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce());
      const signal = fetchSpy.mock.calls[0][1]?.signal;
      expect(signal?.aborted).toBe(false);
      await selectProvider('local');
      expect(signal?.aborted).toBe(true);
      // A provider may still respond even after cancellation.
      pending.resolve(
        Response.json(
          status === 200
            ? { answers: { would_open: { noul: 0.95 } } }
            : { error: 'Rate limited' },
          { status },
        ),
      );
      expect(await result).toBeUndefined();
      expect(
        db
          .prepare(
            'SELECT jev_score, jev_error, jev_processed_at, combined_score FROM articles WHERE id = ?',
          )
          .get(articleId),
      ).toEqual({
        jev_score: null,
        jev_error: '',
        jev_processed_at: null,
        combined_score: null,
      });
      expectNoExternalWork();
    },
  );
});
