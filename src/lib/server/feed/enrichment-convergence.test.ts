import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  },
}));

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: async (id: string) =>
    id === 'test-openai'
      ? {
          id: 'test-openai',
          name: 'Test OpenAI',
          baseUrl: 'https://llm.example.com/v1',
          requiredEnvVars: ['OPENAI_API_KEY'],
          models: [
            { id: 'model-v1', name: 'Model V1', temperature: true },
            { id: 'model-v2', name: 'Model V2', temperature: true },
          ],
        }
      : undefined,
}));

vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: async () => undefined,
}));

describe(
  'enrichment backfill convergence and SystemOne readiness gating',
  { timeout: 15_000 },
  () => {
    let testDb: TestDbHandle;
    const originalAppSecret = process.env.APP_SECRET;
    const originalJevKey = process.env.JEV_API_KEY;
    const originalTypesafeKey = process.env.TYPESAFE_API_KEY;
    const originalSubqKey = process.env.SUBQ_API_KEY;

    type SystemOneCall = {
      title: string;
      summary: string;
      contentExcerpt: string;
      topics: string[];
      contentType: string;
      signals: string[];
    };

    let llmCallsByTitle: Map<string, number>;
    let llmModelsByTitle: Map<string, string[]>;
    let systemOneCalls: SystemOneCall[];
    let truncateTitles: Set<string>;
    let transientFailTitles: Set<string>;

    beforeAll(() => {
      process.env.APP_SECRET =
        'convergence-test-secret-at-least-32-characters-long';
      testDb = createTestDb('feed-me-maybe-convergence-');
    });

    beforeEach(() => {
      vi.restoreAllMocks();
      process.env.JEV_API_KEY = 'test-systemone-key';
      process.env.TYPESAFE_API_KEY = '';
      process.env.SUBQ_API_KEY = '';

      testDb.reset();
      testDb.db
        .prepare(
          `DELETE FROM app_settings
         WHERE key IN (
           'ai_enabled',
           'ai_last_configured_model',
           'provider_cooldown_ai_process',
           'provider_cooldown_jev_process',
           'ranking_feedback_revision'
         )`,
        )
        .run();

      llmCallsByTitle = new Map();
      llmModelsByTitle = new Map();
      systemOneCalls = [];
      truncateTitles = new Set();
      transientFailTitles = new Set();

      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async (input, init): Promise<Response> => {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const bodyText = typeof init?.body === 'string' ? init.body : '{}';
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;

          if (url.startsWith('https://llm.example.com/v1')) {
            const model = String(parsed.model || '');
            const messages = (parsed.messages || []) as Array<{
              role: string;
              content: string;
            }>;
            const userMsg =
              messages.find((m) => m.role === 'user')?.content || '{}';
            const userRecord = JSON.parse(userMsg) as {
              title?: string;
              summary?: string;
              content?: string;
            };
            const title = String(userRecord.title || '');
            llmCallsByTitle.set(title, (llmCallsByTitle.get(title) ?? 0) + 1);
            const seenModels = llmModelsByTitle.get(title) ?? [];
            seenModels.push(model);
            llmModelsByTitle.set(title, seenModels);

            if (transientFailTitles.has(title)) {
              return new Response(
                JSON.stringify({
                  error: { message: 'Upstream gateway timeout' },
                }),
                {
                  status: 503,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }

            if (truncateTitles.has(title)) {
              return new Response(
                JSON.stringify({
                  model,
                  choices: [
                    {
                      finish_reason: 'length',
                      message: { content: '{"summary":"Cut off mid-json' },
                    },
                  ],
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }

            const hasCrawledText = String(userRecord.content || '').includes(
              'EXTRACTED_FULL_BODY',
            );
            return new Response(
              JSON.stringify({
                model,
                usage: { prompt_tokens: 120, completion_tokens: 60 },
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: JSON.stringify({
                        summary: `AI enriched summary for ${title}${hasCrawledText ? ' [from-full-text]' : ''}`,
                        topics: ['distributed_systems', 'databases'],
                        entities: ['SQLite'],
                        contentType: 'analysis',
                        relevanceScore: 0.85,
                        noveltyScore: 0.75,
                        qualityScore: 0.9,
                        signals: ['technical_depth', 'specific_details'],
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          if (!url.includes('/v1/systemone')) {
            return new Response('Not Found', { status: 404 });
          }

          // SystemOne / Jev endpoint
          const state = (parsed.state || {}) as {
            candidate?: {
              title?: string;
              summary?: string;
              content_excerpt?: string;
              topics?: string[];
              content_type?: string;
              signals?: string[];
            };
          };
          const candidate = state.candidate || {};
          systemOneCalls.push({
            title: String(candidate.title || ''),
            summary: String(candidate.summary || ''),
            contentExcerpt: String(candidate.content_excerpt || ''),
            topics: Array.isArray(candidate.topics) ? candidate.topics : [],
            contentType: String(candidate.content_type || ''),
            signals: Array.isArray(candidate.signals) ? candidate.signals : [],
          });

          return new Response(
            JSON.stringify({
              model: 'jev-test',
              answers: { would_open: { noul: 0.82 } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      );
    });

    afterAll(async () => {
      const { stopPolling } = await import('#lib/server/poller.ts');
      stopPolling();
      vi.restoreAllMocks();
      testDb.cleanup();
      if (originalAppSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalAppSecret;
      if (originalJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevKey;
      if (originalTypesafeKey === undefined)
        delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = originalTypesafeKey;
      if (originalSubqKey === undefined) delete process.env.SUBQ_API_KEY;
      else process.env.SUBQ_API_KEY = originalSubqKey;
    });

    async function postAiConfig(body: unknown) {
      const { POST } = await import('../../../routes/api/ai/config/+server');
      return POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);
    }

    it('enriches all 40 unread backlog articles across worker cycles, blocks truncation re-billing on toggles, and allows retry on model change or manual retryFailed', async () => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { getNextQueuedJobAt, runDueJobs } = await import('./job-queue');
      const db = getDb();
      const baseNow = Date.now();

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-backlog', 'https://backlog.example/rss.xml', 'Backlog Feed', 1, 0, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow);

      const insertArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-backlog', ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (let i = 1; i <= 40; i++) {
        const id = `backlog-art-${String(i).padStart(2, '0')}`;
        const title = `Backlog Story ${i}`;
        insertArticle.run(
          id,
          `guid-${i}`,
          `https://backlog.example/posts/${i}`,
          title,
          `Readable feed summary for backlog story ${i} with concrete details.`,
          `<p>Readable feed summary for backlog story ${i} with concrete details.</p>`,
          baseNow + i * 1000,
          baseNow,
          baseNow,
        );
      }

      truncateTitles.add('Backlog Story 5');
      truncateTitles.add('Backlog Story 35');

      const saveRes = await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-test-v1' },
      });
      expect(saveRes.status).toBe(200);

      let cycleNow = baseNow + 60_000;
      for (let cycle = 0; cycle < 16; cycle++) {
        const res = await runDueJobs({ now: cycleNow, maxJobs: 12 });
        cycleNow += 1_000;
        if (
          res.processed === 0 &&
          (getNextQueuedJobAt(cycleNow) ?? Infinity) > cycleNow
        ) {
          break;
        }
      }

      const readyCount = (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'ready'",
          )
          .get() as { count: number }
      ).count;
      const failedCount = (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'failed'",
          )
          .get() as { count: number }
      ).count;
      const jevScoredCount = (
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM articles WHERE feed_id = ? AND jev_score IS NOT NULL',
          )
          .get('feed-backlog') as { count: number }
      ).count;

      expect(readyCount).toBe(38);
      expect(failedCount).toBe(2);
      expect(jevScoredCount).toBe(40);

      const nonTruncatedSystemOne = systemOneCalls.filter(
        (call) =>
          call.title !== 'Backlog Story 5' && call.title !== 'Backlog Story 35',
      );
      expect(nonTruncatedSystemOne).toHaveLength(38);
      for (const call of nonTruncatedSystemOne) {
        expect(call.summary).toContain('AI enriched summary for');
        expect(call.topics).toContain('distributed_systems');
        expect(call.contentType).toBe('analysis');
      }

      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(1);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(1);

      expect((await postAiConfig({ enabled: false })).status).toBe(200);
      expect((await postAiConfig({ enabled: true })).status).toBe(200);
      await runDueJobs({ now: cycleNow + 10_000, maxJobs: 12 });
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(1);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(1);

      expect(
        (
          await postAiConfig({
            providerId: 'test-openai',
            modelId: 'model-v1',
            config: { OPENAI_API_KEY: 'sk-rotated-key' },
          })
        ).status,
      ).toBe(200);
      await runDueJobs({ now: cycleNow + 20_000, maxJobs: 12 });
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(1);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(1);

      truncateTitles.delete('Backlog Story 5');
      const manualRetryRes = await postAiConfig({ retryFailed: true });
      expect(manualRetryRes.status).toBe(200);
      expect(await manualRetryRes.json()).toMatchObject({ queued: 2 });
      await runDueJobs({ now: cycleNow + 35_000, maxJobs: 12 });
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(2);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(2);
      expect(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'ready'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(39);

      truncateTitles.delete('Backlog Story 35');
      const changeModelRes = await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v2',
        config: {},
      });
      expect(changeModelRes.status).toBe(200);
      await runDueJobs({ now: cycleNow + 50_000, maxJobs: 12 });

      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(3);
      expect(llmModelsByTitle.get('Backlog Story 35')).toEqual([
        'model-v1',
        'model-v1',
        'model-v2',
      ]);
      expect(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'ready'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(40);
    });

    it('applies retry cooldown to transient AI failures before automatic re-enrichment', async () => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { FAILED_AI_BACKFILL_COOLDOWN_MS, getRetryDelayMs, runDueJobs } =
        await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-transient' },
      });

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, last_fetch_at, created_at, updated_at)
       VALUES ('feed-transient', 'https://transient.example/rss', 'Transient Feed', 1, ?, ?, ?)`,
      ).run(now, now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-transient', 'feed-transient', 'https://transient.example/1', 'Transient Story', 'Readable summary text.', '<p>Readable summary text.</p>', ?, ?, ?)`,
      ).run(now, now, now);

      transientFailTitles.add('Transient Story');

      await runDueJobs({ now, maxJobs: 4 });
      const attempt2At = now + getRetryDelayMs(1) + 1;
      await runDueJobs({ now: attempt2At, maxJobs: 4 });
      const attempt3At = attempt2At + getRetryDelayMs(2) + 1;
      await runDueJobs({ now: attempt3At, maxJobs: 4 });
      expect(llmCallsByTitle.get('Transient Story')).toBe(3);

      transientFailTitles.delete('Transient Story');
      await runDueJobs({ now: attempt3At + 5_000, maxJobs: 4 });
      expect(llmCallsByTitle.get('Transient Story')).toBe(3);
      expect(systemOneCalls).toHaveLength(1);

      await runDueJobs({
        now: attempt3At + FAILED_AI_BACKFILL_COOLDOWN_MS - 1_000,
        maxJobs: 4,
      });
      expect(llmCallsByTitle.get('Transient Story')).toBe(3);

      const afterCooldown = attempt3At + FAILED_AI_BACKFILL_COOLDOWN_MS + 1_000;
      await runDueJobs({ now: afterCooldown, maxJobs: 4 });
      await runDueJobs({ now: afterCooldown + 15_000, maxJobs: 4 });
      expect(llmCallsByTitle.get('Transient Story')).toBe(4);
      expect(
        db
          .prepare(
            'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('art-transient'),
      ).toEqual({ analysis_status: 'ready' });
    });

    it('enriches articles whose publisher crawl finishes unchanged or fails before SystemOne scores them', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { runDueJobs } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-crawl' },
      });

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-crawl-edge', 'https://crawl-edge.example/rss', 'Crawl Edge Feed', 1, 1, ?, ?, ?)`,
      ).run(now, now, now);

      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
         ('art-unchanged', 'feed-crawl-edge', 'https://crawl-edge.example/unchanged', 'Unchanged Crawl Story', 'Substantial RSS summary that is longer than paywall stub.', '<p>Substantial RSS summary that is longer than paywall stub.</p>', ?, ?, ?),
         ('art-crawl-err', 'feed-crawl-edge', 'https://crawl-edge.example/error', 'Failed Crawl Story', 'Readable RSS summary preserved when publisher fails.', '<p>Readable RSS summary preserved when publisher fails.</p>', ?, ?, ?)`,
      ).run(now, now, now, now - 1000, now, now);

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => {
          if (url.endsWith('/unchanged')) {
            return {
              title: 'Unchanged Crawl Story',
              content: '<p>Tiny.</p>',
              imageUrl: undefined,
            };
          }
          return null;
        },
      );

      await runDueJobs({ now, maxJobs: 8 });
      await runDueJobs({ now: now + 1_000, maxJobs: 8 });

      const statuses = db
        .prepare(
          'SELECT article_id, analysis_status FROM article_ai_metadata ORDER BY article_id',
        )
        .all();
      expect(statuses).toEqual([
        { article_id: 'art-crawl-err', analysis_status: 'ready' },
        { article_id: 'art-unchanged', analysis_status: 'ready' },
      ]);

      expect(systemOneCalls).toHaveLength(2);
      for (const call of systemOneCalls) {
        expect(call.summary).toContain('AI enriched summary for');
        expect(call.topics).toContain('distributed_systems');
        expect(call.contentType).toBe('analysis');
      }
    });

    it('pauses and re-enables feeds (single PATCH and batch POST) to crawl and enrich both current XML entries and older rotated-out unread articles before SystemOne scores them', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const fetcherMod = await import('./fetcher');
      const pollerMod = await import('#lib/server/poller.ts');
      const { PATCH: patchFeed } =
        await import('../../../routes/api/feeds/[id]/+server');
      const { POST: batchFeeds } =
        await import('../../../routes/api/feeds/batch/+server');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { runDueJobs } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-resume' },
      });

      const wakeSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => undefined);

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES
         ('feed-single', 'https://single.example/rss.xml', 'Single Resume Feed', 1, 1, ?, ?),
         ('feed-batch', 'https://batch.example/rss.xml', 'Batch Resume Feed', 1, 1, ?, ?),
         ('feed-stay-paused', 'https://paused.example/rss.xml', 'Stay Paused Feed', 0, 1, ?, ?)`,
      ).run(now, now, now, now, now, now);

      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, hidden, cleared_at, fetched_at, created_at, updated_at)
       VALUES
         ('old-single-unread', 'feed-single', 'g-old-1', 'https://single.example/old-1', 'Older Rotated Single Story', 'Short old teaser 1.', '<p>Short old teaser 1.</p>', 0, NULL, ?, ?, ?),
         ('old-batch-unread', 'feed-batch', 'g-old-2', 'https://batch.example/old-2', 'Older Rotated Batch Story', 'Short old teaser 2.', '<p>Short old teaser 2.</p>', 0, NULL, ?, ?, ?),
         ('cleared-single', 'feed-single', 'g-clr', 'https://single.example/cleared', 'Cleared Story', 'Cleared summary.', '<p>Cleared summary.</p>', 0, ?, ?, ?, ?),
         ('hidden-batch', 'feed-batch', 'g-hid', 'https://batch.example/hidden', 'Hidden Story', 'Hidden summary.', '<p>Hidden summary.</p>', 1, NULL, ?, ?, ?),
         ('stay-paused-art', 'feed-stay-paused', 'g-pau', 'https://paused.example/1', 'Paused Story', 'Paused summary.', '<p>Paused summary.</p>', 0, NULL, ?, ?, ?)`,
      ).run(
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 10_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
      );

      vi.spyOn(fetcherMod, 'fetchFeed').mockImplementation(async (url) => {
        if (url.includes('single.example')) {
          return {
            success: true,
            title: 'Single Resume Feed',
            items: [
              {
                guid: 'g-new-single',
                url: 'https://single.example/new-1',
                title: 'Current XML Single Story',
                summary: 'Short new teaser 1.',
                content: '<p>Short new teaser 1.</p>',
                categories: [],
              },
            ],
          };
        }
        return {
          success: true,
          title: 'Batch Resume Feed',
          items: [
            {
              guid: 'g-new-batch',
              url: 'https://batch.example/new-2',
              title: 'Current XML Batch Story',
              summary: 'Short new teaser 2.',
              content: '<p>Short new teaser 2.</p>',
              categories: [],
            },
          ],
        };
      });

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => ({
          title: 'Extracted',
          content: `<p>EXTRACTED_FULL_BODY from ${url} with detailed paragraphs exceeding any RSS summary length significantly.</p>`,
          imageUrl: undefined,
        }),
      );

      expect(
        (
          await patchFeed({
            params: { id: 'feed-single' },
            request: new Request('http://localhost/api/feeds/feed-single', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: false }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);

      expect(
        (
          await batchFeeds({
            request: new Request('http://localhost/api/feeds/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'disable',
                feedIds: ['feed-batch'],
              }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);

      wakeSpy.mockClear();

      expect(
        (
          await patchFeed({
            params: { id: 'feed-single' },
            request: new Request('http://localhost/api/feeds/feed-single', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: true }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);
      expect(wakeSpy).toHaveBeenCalledTimes(1);

      expect(
        (
          await batchFeeds({
            request: new Request('http://localhost/api/feeds/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'enable',
                feedIds: ['feed-batch'],
              }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);
      expect(wakeSpy).toHaveBeenCalledTimes(2);

      let stepNow = now + 5_000;
      for (let i = 0; i < 6; i++) {
        await runDueJobs({ now: stepNow, maxJobs: 16 });
        stepNow += 1_000;
      }

      expect(systemOneCalls).toHaveLength(4);
      const scoredTitles = systemOneCalls.map((c) => c.title).sort();
      expect(scoredTitles).toEqual([
        'Current XML Batch Story',
        'Current XML Single Story',
        'Older Rotated Batch Story',
        'Older Rotated Single Story',
      ]);

      for (const call of systemOneCalls) {
        expect(call.contentExcerpt).toContain('EXTRACTED_FULL_BODY');
        expect(call.summary).toContain('[from-full-text]');
        expect(call.topics).toContain('distributed_systems');
      }

      expect(llmCallsByTitle.has('Cleared Story')).toBe(false);
      expect(llmCallsByTitle.has('Hidden Story')).toBe(false);
      expect(llmCallsByTitle.has('Paused Story')).toBe(false);
    });

    it('wakes the worker and completes crawl + AI enrichment before SystemOne scores articles recovered via unhide, restore, unreject, boost, and undo', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { applyArticleState, undoArticleState } =
        await import('#lib/server/article-state.ts');
      const { recordInteraction } = await import('#lib/server/interactions.ts');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { runDueJobs } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-recover' },
      });

      const wakeSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => undefined);

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => ({
          title: 'Recovered Full Text',
          content: `<p>EXTRACTED_FULL_BODY for recovered article ${url} with detailed analysis prose.</p>`,
          imageUrl: undefined,
        }),
      );

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-recover', 'https://recover.example/rss', 'Recover Feed', 1, 1, ?, ?, ?)`,
      ).run(now, now, now);

      const insertSkipped = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-recover', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertSkipped.run(
        'rec-state-unhide',
        'https://recover.example/1',
        'Recovered State Unhide',
        'Teaser 1.',
        '<p>Teaser 1.</p>',
        1,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-state-restore',
        'https://recover.example/2',
        'Recovered State Restore',
        'Teaser 2.',
        '<p>Teaser 2.</p>',
        1,
        1,
        1,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-state-unreject',
        'https://recover.example/3',
        'Recovered State Unreject',
        'Teaser 3.',
        '<p>Teaser 3.</p>',
        1,
        1,
        1,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-state-boost',
        'https://recover.example/4',
        'Recovered State Boost',
        'Teaser 4.',
        '<p>Teaser 4.</p>',
        1,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-undo-hide',
        'https://recover.example/5',
        'Recovered Undo Hide',
        'Teaser 5.',
        '<p>Teaser 5.</p>',
        0,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-interaction-unhide',
        'https://recover.example/6',
        'Orthogonal Digest Entry',
        'Briefing alpha.',
        '<p>Briefing alpha.</p>',
        1,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-interaction-boost',
        'https://recover.example/7',
        'Recovered Interaction Boost',
        'Teaser 7.',
        '<p>Teaser 7.</p>',
        1,
        1,
        1,
        now,
        now,
        now,
      );

      const hideOp = applyArticleState({
        articleIds: ['rec-undo-hide'],
        action: 'hide',
        idempotencyKey: 'hide-rec-5',
      });

      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('auto-hide-6', 'rec-interaction-unhide', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
      ).run(now);

      wakeSpy.mockClear();

      applyArticleState({ articleIds: ['rec-state-unhide'], action: 'unhide' });
      expect(wakeSpy).toHaveBeenCalledTimes(1);

      applyArticleState({
        articleIds: ['rec-state-restore'],
        action: 'restore',
      });
      expect(wakeSpy).toHaveBeenCalledTimes(2);

      applyArticleState({
        articleIds: ['rec-state-unreject'],
        action: 'unreject',
      });
      expect(wakeSpy).toHaveBeenCalledTimes(3);

      applyArticleState({ articleIds: ['rec-state-boost'], action: 'boost' });
      expect(wakeSpy).toHaveBeenCalledTimes(4);

      undoArticleState({ operationId: hideOp.operationId });
      expect(wakeSpy).toHaveBeenCalledTimes(5);

      recordInteraction('rec-interaction-unhide', 'unhide');
      expect(wakeSpy).toHaveBeenCalledTimes(6);

      recordInteraction('rec-interaction-boost', 'boost');
      expect(wakeSpy).toHaveBeenCalledTimes(7);

      let stepNow = now + 20_000;
      for (let i = 0; i < 6; i++) {
        await runDueJobs({ now: stepNow, maxJobs: 16 });
        stepNow += 1_000;
      }

      expect(systemOneCalls).toHaveLength(7);
      for (const call of systemOneCalls) {
        expect(call.contentExcerpt).toContain('EXTRACTED_FULL_BODY');
        expect(call.summary).toContain('[from-full-text]');
        expect(call.topics).toContain('distributed_systems');
        expect(call.contentType).toBe('analysis');
      }

      const scoredCount = (
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM articles WHERE feed_id = ? AND jev_score IS NOT NULL',
          )
          .get('feed-recover') as { count: number }
      ).count;
      expect(scoredCount).toBe(7);
    });

    it('preserves preference/ranking readiness guard across bounded waves, saved-item exemptions, and AI cooldowns after a resume', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const fetcherMod = await import('./fetcher');
      const { PATCH: patchFeed } =
        await import('../../../routes/api/feeds/[id]/+server');
      const { recordInteraction } = await import('#lib/server/interactions.ts');
      const {
        flushRankingRefreshQueue,
        getRankingFeedbackRevision,
        markArticleForRankingRefresh,
      } = await import('#lib/server/ranking-freshness.ts');
      const { getDb } = await import('#lib/server/db/index.ts');
      const {
        AI_PROCESS_JOB_TYPE,
        getNextQueuedJobAt,
        runDueJobs,
        setProviderCooldown,
      } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();
      const t0 = now - 120_000;

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-resume-wave-guard' },
      });

      vi.spyOn(fetcherMod, 'fetchFeed').mockResolvedValue({
        success: true,
        title: 'Resume Wave Guard Feed',
        items: [],
      });

      let maxObservedActiveAi = 0;
      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => {
          const activeAi = (
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
              )
              .get() as { count: number }
          ).count;
          maxObservedActiveAi = Math.max(maxObservedActiveAi, activeAi);
          return {
            title: 'Extracted Full Text',
            content: `<p>EXTRACTED_FULL_BODY from ${url} with comprehensive systems benchmarks and implementation details exceeding 500 characters easily so full-text readiness settles cleanly across waves.</p>`,
            imageUrl: undefined,
          };
        },
      );

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES
           ('pref-train-guard', 'https://train-guard.example/rss', 'Train Guard', 1, 0, ?, ?),
           ('feed-resume-guard', 'https://resume-guard.example/rss', 'Resume Wave Guard Feed', 0, 1, ?, ?)`,
      ).run(t0, t0, t0, t0);

      for (let i = 0; i < 4; i += 1) {
        db.prepare(
          `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
           VALUES (?, 'pref-train-guard', ?, ?, 'Speculative token launch coverage', '["cryptocurrency","nft"]', ?, ?, ?)`,
        ).run(
          `neg-seed-${i}`,
          `https://train-guard.example/neg-${i}`,
          `Crypto NFT Token Mania Part ${i}`,
          now - 10 - i,
          now,
          now,
        );
        recordInteraction(`neg-seed-${i}`, 'thumbs_down');
      }
      const seedScoredAt = Date.now() + 10;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, read, jev_score, jev_processed_at, ranking_refreshed_at, fetched_at, created_at, updated_at)
         VALUES ('pos-seed-db', 'pref-train-guard', 'https://train-guard.example/pos', 'DB Engine', 'Database storage', '["databases"]', 1, 0.9, ?, ?, ?, ?, ?)`,
      ).run(seedScoredAt, seedScoredAt, now - 5, now, now);
      recordInteraction('pos-seed-db', 'boost');
      db.prepare(
        'UPDATE articles SET jev_score = 0.9, jev_processed_at = ?, ranking_refreshed_at = ? WHERE id = ?',
      ).run(Date.now() + 10, Date.now() + 10, 'pos-seed-db');
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare('DELETE FROM jobs').run();
      systemOneCalls.length = 0;

      const insArticle = db.prepare(
        `INSERT INTO articles (
           id, feed_id, guid, url, title, summary, content, categories,
           read, saved, jev_score, jev_processed_at, ranking_refreshed_at,
           heuristic_score, fetched_at, created_at, updated_at
         ) VALUES (?, 'feed-resume-guard', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 50, ?, ?, ?)`,
      );
      const fullArchiveContent = `<p>${'Archived read story with full inline body text that does not require publisher crawling. '.repeat(8)}</p>`;

      db.transaction(() => {
        insArticle.run(
          'guard-disliked-unread',
          'g-disliked',
          'https://resume-guard.example/disliked',
          'Crypto NFT Token Mania Returns',
          'Another speculative token launch teaser.',
          '<p>Another speculative token launch teaser.</p>',
          '["cryptocurrency","nft"]',
          0,
          0,
          null,
          null,
          null,
          now - 500,
          t0,
          t0,
        );

        for (let i = 1; i <= 30; i += 1) {
          const id = `guard-unread-${String(i).padStart(3, '0')}`;
          insArticle.run(
            id,
            `g-unread-${i}`,
            `https://resume-guard.example/unread-${i}`,
            `Guard Unread Story ${i}`,
            `Short teaser for unread story ${i}.`,
            `<p>Short teaser for unread story ${i}.</p>`,
            '["databases"]',
            0,
            0,
            null,
            null,
            null,
            now - i * 1_000,
            t0,
            t0,
          );
        }

        // 1 permanently truncated unread item whose metadata was settled 'skipped' on prior pause -> must NOT re-queue AI on resume
        insArticle.run(
          'guard-truncated-skipped',
          'g-truncated',
          'https://resume-guard.example/truncated',
          'Guard Permanently Truncated Story',
          fullArchiveContent,
          fullArchiveContent,
          '["databases"]',
          0,
          0,
          null,
          null,
          null,
          now - 30_500,
          t0,
          t0,
        );
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
           VALUES ('meta-trunc-guard', 'guard-truncated-skipped', 'skipped', '', ?, ?)`,
        ).run(t0, t0);
        db.prepare(
          `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
           VALUES ('job-trunc-guard', 'ai_process', 'failed', '{"articleId":"guard-truncated-skipped","feedId":"feed-resume-guard"}', '{"permanent":true,"truncation":true}', 'AI output truncated at token limit', 1, 3, ?, ?)`,
        ).run(t0, t0);

        insArticle.run(
          'guard-stale-read',
          'g-stale-read',
          'https://resume-guard.example/stale-read',
          'Guard Stale Read Archive',
          'Summary of stale read archive story.',
          fullArchiveContent,
          '["databases"]',
          1,
          0,
          0.65,
          t0,
          t0,
          now - 31_000,
          t0,
          t0,
        );

        const archiveBaseAt = now - 35 * 24 * 60 * 60 * 1000;
        const currentScoreAt = Date.now() + 10;
        for (let i = 32; i <= 101; i += 1) {
          insArticle.run(
            `guard-archive-${i}`,
            `g-archive-${i}`,
            `https://resume-guard.example/archive-${i}`,
            `Guard Read Archive ${i}`,
            'Archived summary.',
            fullArchiveContent,
            '["databases"]',
            1,
            0,
            0.7,
            currentScoreAt,
            currentScoreAt,
            archiveBaseAt - i * 1_000,
            t0,
            t0,
          );
        }

        insArticle.run(
          'guard-saved-read',
          'g-saved-102',
          'https://resume-guard.example/saved-102',
          'Guard Saved Read Bookmark 102',
          'Short teaser for saved read bookmark 102.',
          '<p>Short teaser for saved read bookmark 102.</p>',
          '["databases"]',
          1,
          1,
          null,
          null,
          null,
          archiveBaseAt - 102_000,
          t0,
          t0,
        );
        insArticle.run(
          'guard-saved-disliked-cat',
          'g-saved-103',
          'https://resume-guard.example/saved-103',
          'Crypto NFT Token Mania Saved Bookmark 103',
          'Another speculative token launch teaser for saved bookmark 103.',
          '<p>Another speculative token launch teaser for saved bookmark 103.</p>',
          '["cryptocurrency","nft"]',
          1,
          1,
          0.81,
          t0,
          t0,
          archiveBaseAt - 103_000,
          t0,
          t0,
        );
        db.prepare(
          `UPDATE articles SET body_origin = 'full' WHERE id IN ('guard-saved-read', 'guard-saved-disliked-cat')`,
        ).run();
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
           VALUES ('meta-saved-skipped', 'guard-saved-disliked-cat', 'skipped', '', ?, ?)`,
        ).run(t0, t0);
        db.prepare(
          `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, started_at, completed_at, created_at)
           VALUES
             ('crawl-done-stale-read', 'article_crawl', 'completed', '{"articleId":"guard-stale-read","feedId":"feed-resume-guard"}', '{"status":"updated"}', 1, 2, ?, ?, ?, ?),
             ('crawl-done-trunc', 'article_crawl', 'completed', '{"articleId":"guard-truncated-skipped","feedId":"feed-resume-guard"}', '{"status":"updated"}', 1, 2, ?, ?, ?, ?)`,
        ).run(t0, t0, t0, t0, t0, t0, t0, t0);
      })();

      const resumeRes = await patchFeed({
        params: { id: 'feed-resume-guard' },
        request: new Request('http://localhost/api/feeds/feed-resume-guard', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      expect(resumeRes.status).toBe(200);

      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('guard-disliked-unread'),
      ).toEqual({ hidden: 1 });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('guard-saved-disliked-cat'),
      ).toEqual({ hidden: 0 });
      expect(
        db
          .prepare(
            'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('guard-saved-disliked-cat'),
      ).toEqual({ analysis_status: 'pending' });
      expect(
        db
          .prepare(
            'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('guard-truncated-skipped'),
      ).toEqual({ analysis_status: 'skipped' });

      const initialQueuedAi = (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
          )
          .get() as { count: number }
      ).count;
      expect(initialQueuedAi).toBe(25);

      db.prepare('UPDATE articles SET heuristic_score = 10 WHERE id = ?').run(
        'guard-saved-read',
      );
      const bumpedRev = getRankingFeedbackRevision(db) + 1;
      markArticleForRankingRefresh('guard-saved-read', bumpedRev, now + 100);
      expect(await flushRankingRefreshQueue(now + 20_000, 8)).toBe(1);
      const savedAfterFlush = db
        .prepare(
          `SELECT a.heuristic_score, q.heuristic_revision
           FROM articles a
           JOIN ranking_refresh_queue q ON q.article_id = a.id
           WHERE a.id = ?`,
        )
        .get('guard-saved-read') as {
        heuristic_score: number;
        heuristic_revision: number | null;
      };
      expect(savedAfterFlush.heuristic_score).toBeGreaterThan(60);
      expect(savedAfterFlush.heuristic_revision).toBe(bumpedRev);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM jobs WHERE type = 'jev_process' AND json_extract(payload, '$.articleId') = 'guard-saved-read'",
          )
          .get(),
      ).toEqual({ count: 0 });

      let cycleNow = now + 25_000;
      for (let i = 0; i < 6; i += 1) {
        const activeAi = (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
            )
            .get() as { count: number }
        ).count;
        expect(activeAi).toBeLessThanOrEqual(25);
        await runDueJobs({ now: cycleNow, maxJobs: 14 });
        cycleNow += 1_000;
        const remainingWave1 = (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
            )
            .get() as { count: number }
        ).count;
        if (remainingWave1 === 0) break;
      }

      db.prepare(
        "DELETE FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      ).run();
      const cooldownUntil = cycleNow + 120_000;
      setProviderCooldown(AI_PROCESS_JOB_TYPE, cooldownUntil, cycleNow);
      await runDueJobs({ now: cycleNow + 500, maxJobs: 16 });

      for (const call of systemOneCalls) {
        if (
          call.title === 'Guard Stale Read Archive' ||
          call.title === 'Guard Permanently Truncated Story'
        ) {
          continue;
        }
        if (
          call.title === 'Guard Saved Read Bookmark 102' ||
          call.title === 'Crypto NFT Token Mania Saved Bookmark 103'
        ) {
          expect(call.contentExcerpt).not.toContain('EXTRACTED_FULL_BODY');
          expect(call.summary).toContain('AI enriched summary for ');
          expect(call.topics).toContain('distributed_systems');
          continue;
        }
        expect(call.contentExcerpt).toContain('EXTRACTED_FULL_BODY');
        expect(call.summary).toContain('[from-full-text]');
        expect(call.topics).toContain('distributed_systems');
      }

      cycleNow = cooldownUntil + 1_000;
      for (let cycle = 0; cycle < 20; cycle += 1) {
        const activeAi = (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
            )
            .get() as { count: number }
        ).count;
        expect(activeAi).toBeLessThanOrEqual(25);
        const res = await runDueJobs({ now: cycleNow, maxJobs: 16 });
        cycleNow += 1_000;
        if (
          res.processed === 0 &&
          (getNextQueuedJobAt(cycleNow) ?? Infinity) > cycleNow
        ) {
          break;
        }
      }
      expect(maxObservedActiveAi).toBeLessThanOrEqual(25);

      for (const title of llmCallsByTitle.keys()) {
        expect(title).not.toContain('Archive');
        expect(title).not.toBe('Crypto NFT Token Mania Returns');
        expect(title).not.toBe('Guard Permanently Truncated Story');
      }
      expect(llmCallsByTitle.size).toBe(32);

      expect(systemOneCalls).toHaveLength(34);
      const callCountsByTitle = new Map<string, number>();
      for (const call of systemOneCalls) {
        callCountsByTitle.set(
          call.title,
          (callCountsByTitle.get(call.title) ?? 0) + 1,
        );
        if (
          call.title === 'Guard Stale Read Archive' ||
          call.title === 'Guard Permanently Truncated Story'
        ) {
          expect(call.topics).toEqual([]);
        } else if (
          call.title === 'Guard Saved Read Bookmark 102' ||
          call.title === 'Crypto NFT Token Mania Saved Bookmark 103'
        ) {
          expect(call.contentExcerpt).not.toContain('EXTRACTED_FULL_BODY');
          expect(call.summary).toContain('AI enriched summary for ');
          expect(call.topics).toContain('distributed_systems');
        } else {
          expect(call.contentExcerpt).toContain('EXTRACTED_FULL_BODY');
          expect(call.summary).toContain('[from-full-text]');
          expect(call.topics).toContain('distributed_systems');
        }
      }
      expect(Math.max(...callCountsByTitle.values())).toBe(1);
      expect(callCountsByTitle.get('Guard Saved Read Bookmark 102')).toBe(1);
      expect(
        callCountsByTitle.get('Crypto NFT Token Mania Saved Bookmark 103'),
      ).toBe(1);
      expect(callCountsByTitle.get('Guard Stale Read Archive')).toBe(1);
      expect(callCountsByTitle.get('Guard Permanently Truncated Story')).toBe(
        1,
      );
    });

    it('sends zero loopback HTTP calls during an APP_SECRET mismatch and retries articles with mismatched-fingerprint aiBackfillRecovery exclusions once APP_SECRET matches', async () => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { AI_SECRET_KEY_FINGERPRINT_SETTING, getAiSecretKeyFingerprint } =
        await import('#lib/server/ai/credentials.ts');
      const {
        AI_PROCESS_JOB_TYPE,
        enqueueAiBackfill,
        getProviderCooldown,
        refillAiBackfillWave,
        runDueJobs,
        setProviderCooldown,
      } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();
      const previousSecret = process.env.APP_SECRET;
      const secretA = 'm'.repeat(32);
      const secretB = 'n'.repeat(32);

      const dns = await import('node:dns/promises');
      vi.spyOn(dns.default, 'lookup').mockResolvedValue([
        { address: '127.0.0.1', family: 4 },
      ] as never);

      let loopbackFetchCount = 0;
      const seenAuthHeaders: Array<string | null> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith('http://127.0.0.1:11434/v1')) {
            loopbackFetchCount += 1;
            seenAuthHeaders.push(
              new Headers(init?.headers).get('authorization'),
            );
            const bodyObj = JSON.parse(
              typeof init?.body === 'string' ? init.body : '{}',
            ) as { messages?: Array<{ role: string; content: string }> };
            const userJson =
              bodyObj.messages?.find((m) => m.role === 'user')?.content || '{}';
            const parsedUser = JSON.parse(userJson) as { title?: string };
            return new Response(
              JSON.stringify({
                model: 'llama3.2:latest',
                usage: { prompt_tokens: 100, completion_tokens: 50 },
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: JSON.stringify({
                        summary: `Loopback enriched summary for ${parsedUser.title || 'story'}`,
                        topics: ['distributed_systems', 'databases'],
                        entities: ['SQLite'],
                        contentType: 'analysis',
                        relevanceScore: 0.85,
                        noveltyScore: 0.75,
                        qualityScore: 0.9,
                        signals: ['technical_depth', 'specific_details'],
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return Response.json({ score: 0.8 });
        }),
      );

      try {
        process.env.APP_SECRET = secretA;
        const fpA = getAiSecretKeyFingerprint();
        await postAiConfig({
          providerId: 'custom',
          modelId: 'llama3.2:latest',
          customBaseUrl: 'http://127.0.0.1:11434/v1',
          config: { apiKey: 'loopback-gateway-secret' },
        });
        // Clear initial backfill jobs before seeding test articles
        db.prepare('DELETE FROM jobs').run();

        db.prepare(
          `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
           VALUES ('feed-mismatch-loopback', 'https://loopback-test.example/rss', 'Loopback Feed', 1, 0, ?, ?)`,
        ).run(now - 10_000, now - 10_000);

        const insArticle = db.prepare(
          `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
           VALUES (?, 'feed-mismatch-loopback', ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        );
        insArticle.run(
          'art-fresh-mismatch',
          'g-fresh',
          'https://loopback-test.example/fresh',
          'Fresh Loopback Story',
          'Detailed summary text for fresh story.',
          '<p>Detailed summary text for fresh story.</p>',
          now - 3_000,
          now - 3_000,
          now - 3_000,
        );
        insArticle.run(
          'art-recovery-mismatch',
          'g-rec-mismatch',
          'https://loopback-test.example/rec-mismatch',
          'Mismatched Secret Recovery Story',
          'Detailed summary text for mismatched secret recovery story.',
          '<p>Detailed summary text for mismatched secret recovery story.</p>',
          now - 2_000,
          now - 2_000,
          now - 2_000,
        );
        insArticle.run(
          'art-recovery-same-secret',
          'g-rec-same',
          'https://loopback-test.example/rec-same',
          'Same Secret Exhausted Recovery Story',
          'Detailed summary text for genuine same-secret recovery failure.',
          '<p>Detailed summary text for genuine same-secret recovery failure.</p>',
          now - 1_000,
          now - 1_000,
          now - 1_000,
        );

        // Switch to mismatched secretB: runtime and worker must send ZERO loopback calls
        process.env.APP_SECRET = secretB;
        const fpB = getAiSecretKeyFingerprint();
        expect(refillAiBackfillWave({ now })).toBe(0);
        expect(enqueueAiBackfill({ now, limit: 25 })).toBe(0);
        await runDueJobs({ now, maxJobs: 10 });
        expect(loopbackFetchCount).toBe(0);

        // Seed a failed aiBackfillRecovery job + provider cooldown recorded under mismatched secretB,
        // plus a genuine failed aiBackfillRecovery job recorded under matching secretA
        setProviderCooldown(AI_PROCESS_JOB_TYPE, now + 600_000, now);
        db.prepare(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(AI_SECRET_KEY_FINGERPRINT_SETTING, fpB, now);
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
           VALUES
             ('meta-rec-mismatch', 'art-recovery-mismatch', 'failed', 'HTTP 401 under wrong secret', ?, ?),
             ('meta-rec-same', 'art-recovery-same-secret', 'failed', 'Upstream error under matching secret', ?, ?)`,
        ).run(now - 500, now - 500, now - 7_200_000, now - 7_200_000);
        db.prepare(
          `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
           VALUES
             ('job-rec-mismatch', 'ai_process', 'failed', ?, ?, 'HTTP 401', 3, 3, ?, ?),
             ('job-rec-same', 'ai_process', 'failed', ?, ?, 'HTTP 502', 3, 3, ?, ?)`,
        ).run(
          JSON.stringify({
            articleId: 'art-recovery-mismatch',
            feedId: 'feed-mismatch-loopback',
            aiBackfillRecovery: true,
            secretFingerprint: fpB,
          }),
          JSON.stringify({ secretFingerprint: fpB }),
          now - 500,
          now - 500,
          JSON.stringify({
            articleId: 'art-recovery-same-secret',
            feedId: 'feed-mismatch-loopback',
            aiBackfillRecovery: true,
            secretFingerprint: fpA,
          }),
          JSON.stringify({ secretFingerprint: fpA }),
          now - 7_200_000,
          now - 7_200_000,
        );

        // Restore matching secretA: cooldown & mismatched-fingerprint recovery exclusion are ignored,
        // while genuine same-secret recovery exclusion still holds!
        process.env.APP_SECRET = secretA;
        expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 100)).toBe(0);
        const queuedAfterRestore = refillAiBackfillWave({ now: now + 100 });
        expect(queuedAfterRestore).toBe(2);
        expect(
          db
            .prepare('SELECT value FROM app_settings WHERE key = ?')
            .pluck()
            .get(AI_SECRET_KEY_FINGERPRINT_SETTING),
        ).toBe(fpA);

        await runDueJobs({ now: now + 200, maxJobs: 10 });
        expect(loopbackFetchCount).toBe(2);
        expect(seenAuthHeaders).toEqual([
          'Bearer loopback-gateway-secret',
          'Bearer loopback-gateway-secret',
        ]);

        const statuses = db
          .prepare(
            'SELECT article_id, analysis_status FROM article_ai_metadata ORDER BY article_id ASC',
          )
          .all();
        expect(statuses).toEqual([
          { article_id: 'art-fresh-mismatch', analysis_status: 'ready' },
          { article_id: 'art-recovery-mismatch', analysis_status: 'ready' },
          { article_id: 'art-recovery-same-secret', analysis_status: 'failed' },
        ]);
      } finally {
        if (previousSecret === undefined) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = previousSecret;
      }
    });
  },
);
