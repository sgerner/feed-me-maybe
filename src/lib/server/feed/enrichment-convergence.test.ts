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
        'Recovered Interaction Unhide',
        'Teaser 6.',
        '<p>Teaser 6.</p>',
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

      recordInteraction('rec-interaction-unhide', 'unhide');
      expect(wakeSpy).toHaveBeenCalledTimes(2);

      applyArticleState({
        articleIds: ['rec-state-restore'],
        action: 'restore',
      });
      expect(wakeSpy).toHaveBeenCalledTimes(3);

      applyArticleState({
        articleIds: ['rec-state-unreject'],
        action: 'unreject',
      });
      expect(wakeSpy).toHaveBeenCalledTimes(4);

      applyArticleState({ articleIds: ['rec-state-boost'], action: 'boost' });
      expect(wakeSpy).toHaveBeenCalledTimes(5);

      undoArticleState({ operationId: hideOp.operationId });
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

    it('cancels active feed_fetch leases across pause, URL edit, and deletion without leaking ranking-provider work while enforcing feed health precedence', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { getAllFeedHealth, getFeedHealth } =
        await import('#lib/server/feed-management.ts');
      const { enqueueFeedFetch, enqueueJevProcess, getJob, runDueJobs } =
        await import('./job-queue');
      const { DELETE: deleteFeed, PATCH: patchFeed } =
        await import('../../../routes/api/feeds/[id]/+server');
      const { POST: batchFeeds } =
        await import('../../../routes/api/feeds/batch/+server');
      const db = getDb();
      const baseNow = Date.now();

      type DeferredResponse = {
        started: Promise<void>;
        release: (response: Response) => void;
      };
      function createDeferredResponse(): DeferredResponse {
        let markStarted!: () => void;
        let resolveResponse!: (response: Response) => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        const responsePromise = new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        });
        return {
          started,
          release: (response: Response) => resolveResponse(response),
          get wait() {
            markStarted();
            return responsePromise;
          },
        } as DeferredResponse & { wait: Promise<Response> };
      }

      const gatedFeeds = new Map<
        string,
        DeferredResponse & { wait: Promise<Response> }
      >();
      const staticFeeds = new Map<string, () => Response>();
      const rankingCalls: Array<{
        endpoint: string;
        model: string;
        title: string;
        summary: string;
        contentExcerpt: string;
      }> = [];

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => ({
          title: 'Extracted Publisher Story',
          content: `<p>EXTRACTED_FULL_BODY from ${url} with detailed systems engineering benchmarks.</p>`,
          imageUrl: undefined,
        }),
      );

      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async (input, init): Promise<Response> => {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const gated = gatedFeeds.get(url);
          if (gated) {
            return gated.wait;
          }
          const responder = staticFeeds.get(url);
          if (responder) {
            return responder();
          }

          const bodyText = typeof init?.body === 'string' ? init.body : '{}';
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;

          if (url.startsWith('https://llm.example.com/v1')) {
            const model = String(parsed.model || 'model-v1');
            const messages = (parsed.messages || []) as Array<{
              role: string;
              content: string;
            }>;
            const userMsg =
              messages.find((m) => m.role === 'user')?.content || '{}';
            const userRecord = JSON.parse(userMsg) as {
              title?: string;
              content?: string;
            };
            const title = String(userRecord.title || '');
            const hasCrawled = String(userRecord.content || '').includes(
              'EXTRACTED_FULL_BODY',
            );
            return new Response(
              JSON.stringify({
                model,
                usage: { prompt_tokens: 90, completion_tokens: 45 },
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: JSON.stringify({
                        summary: `AI summary for ${title}${hasCrawled ? ' [from-full-text]' : ''}`,
                        topics: ['systems'],
                        entities: ['SQLite'],
                        contentType: 'analysis',
                        relevanceScore: 0.88,
                        noveltyScore: 0.72,
                        qualityScore: 0.91,
                        signals: ['technical_depth'],
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          if (
            url === 'https://api.typesafe.ai/v1/systemone' ||
            url === 'https://api.subq.ai/v1/systemone'
          ) {
            const state = (parsed.state || {}) as {
              candidate?: {
                title?: string;
                summary?: string;
                content_excerpt?: string;
              };
            };
            const candidate = state.candidate || {};
            rankingCalls.push({
              endpoint: url,
              model: String(parsed.model || ''),
              title: String(candidate.title || ''),
              summary: String(candidate.summary || ''),
              contentExcerpt: String(candidate.content_excerpt || ''),
            });
            return new Response(
              JSON.stringify({
                model: String(parsed.model || 'jev-latest'),
                answers: { would_open: { noul: 0.84 } },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          throw new Error(`Unexpected fetch URL in convergence test: ${url}`);
        },
      );

      const rssXml = (
        feedTitle: string,
        items: Array<{
          guid: string;
          url: string;
          title: string;
          desc: string;
        }>,
      ) =>
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${feedTitle}</title>${items
            .map(
              (item) =>
                `<item><guid>${item.guid}</guid><link>${item.url}</link><title>${item.title}</title><description>${item.desc}</description></item>`,
            )
            .join('')}</channel></rss>`,
          {
            status: 200,
            headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' },
          },
        );

      // ---------------------------------------------------------------------------
      // Phase 1: Mid-lease PAUSE (single PATCH & batch disable) + pause-then-resume
      // with ranking provider ('jev') in ranking-only mode (AI disabled)
      // ---------------------------------------------------------------------------
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'false', ?), ('ranking_provider', 'jev', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(baseNow, baseNow);

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, error_count, last_error, last_fetch_status, last_fetch_at, created_at, updated_at)
         VALUES ('lease-pause-single', 'https://pause-single.example/rss.xml', 'Pause Single', 1, 1, 0, '', 'success', ?, ?, ?),
                ('lease-pause-batch-err', 'https://pause-batch.example/rss.xml', 'Pause Batch Err', 1, 0, 2, 'HTTP 502', 'error', ?, ?, ?),
                ('lease-pause-resume', 'https://pause-resume.example/rss.xml', 'Pause Resume', 1, 0, 1, 'Prior timeout', 'error', ?, ?, ?)`,
      ).run(
        baseNow - 120_000,
        baseNow - 120_000,
        baseNow - 120_000,
        baseNow - 60_000,
        baseNow - 120_000,
        baseNow - 60_000,
        baseNow - 60_000,
        baseNow - 120_000,
        baseNow - 60_000,
      );
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, error_message, started_at, completed_at, created_at)
         VALUES ('log-pause-single-ok', 'lease-pause-single', 'success', '', ?, ?, ?),
                ('log-pause-batch-err', 'lease-pause-batch-err', 'error', 'HTTP 502', ?, ?, ?),
                ('log-pause-resume-err', 'lease-pause-resume', 'error', 'Prior timeout', ?, ?, ?)`,
      ).run(
        baseNow - 120_000,
        baseNow - 119_900,
        baseNow - 120_000,
        baseNow - 60_000,
        baseNow - 59_900,
        baseNow - 60_000,
        baseNow - 60_000,
        baseNow - 59_900,
        baseNow - 60_000,
      );

      // Seed existing article + queued crawl/AI/Jev/refresh work on lease-pause-single to verify pause clears all queued work
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES ('art-pause-existing', 'lease-pause-single', 'https://pause-single.example/existing', 'Existing Unscored', 'Short teaser.', '<p>Short teaser.</p>', ?, ?, ?)`,
      ).run(baseNow - 100_000, baseNow - 100_000, baseNow - 100_000);
      db.prepare(
        `INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at)
         VALUES ('art-pause-existing', 1, 1, ?, ?)`,
      ).run(baseNow + 60_000, baseNow);
      enqueueJevProcess('art-pause-existing', {
        feedId: 'lease-pause-single',
        now: baseNow,
      });

      const gatePauseSingle = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      const gatePauseBatch = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      const gatePauseResume = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      gatedFeeds.set('https://pause-single.example/rss.xml', gatePauseSingle);
      gatedFeeds.set('https://pause-batch.example/rss.xml', gatePauseBatch);
      gatedFeeds.set('https://pause-resume.example/rss.xml', gatePauseResume);

      const jobPauseSingle = enqueueFeedFetch('lease-pause-single', {
        force: true,
        now: baseNow,
      });
      const jobPauseBatch = enqueueFeedFetch('lease-pause-batch-err', {
        force: true,
        now: baseNow + 1,
      });
      const jobPauseResume = enqueueFeedFetch('lease-pause-resume', {
        force: true,
        now: baseNow + 2,
      });

      const phase1Worker = runDueJobs({ now: baseNow + 10, maxJobs: 12 });
      await Promise.all([
        gatePauseSingle.started,
        gatePauseBatch.started,
        gatePauseResume.started,
      ]);

      // All three leases are actively 'processing' and health reports 'fetching'
      expect(getJob(jobPauseSingle.id)?.status).toBe('processing');
      expect(getJob(jobPauseBatch.id)?.status).toBe('processing');
      expect(getJob(jobPauseResume.id)?.status).toBe('processing');
      expect(getFeedHealth('lease-pause-single')?.status).toBe('fetching');
      expect(getFeedHealth('lease-pause-batch-err')?.status).toBe('fetching');
      expect(getFeedHealth('lease-pause-resume')?.status).toBe('fetching');

      // Pause lease-pause-single via PATCH while lease is active
      const patchPauseRes = await patchFeed({
        params: { id: 'lease-pause-single' },
        request: new Request('http://localhost/api/feeds/lease-pause-single', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        }),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof patchFeed>[0]);
      expect(patchPauseRes.status).toBe(200);
      const patchPauseJson = (await patchPauseRes.json()) as {
        health: { status: string; lastFetchStatus: string };
      };
      expect(patchPauseJson.health).toMatchObject({
        status: 'disabled',
        lastFetchStatus: 'success',
      });

      // Pause lease-pause-batch-err and lease-pause-resume via batch disable while leases are active
      const batchDisableRes = await batchFeeds({
        request: new Request('http://localhost/api/feeds/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'disable',
            feedIds: ['lease-pause-batch-err', 'lease-pause-resume'],
          }),
        }),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof batchFeeds>[0]);
      expect(batchDisableRes.status).toBe(200);

      // Failed-only feed preserves error state and null lastSuccessAt without fabricating 'success'
      expect(getFeedHealth('lease-pause-batch-err')).toMatchObject({
        status: 'disabled',
        lastFetchStatus: 'error',
        errorCount: 2,
        lastSuccessAt: null,
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND type IN ('article_crawl', 'ai_process', 'jev_process') AND json_extract(payload, '$.feedId') = 'lease-pause-single'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db
          .prepare(
            'SELECT COUNT(*) FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .pluck()
          .get('art-pause-existing'),
      ).toBe(0);

      // Immediately re-enable lease-pause-resume BEFORE its canceled lease unwinds:
      // health must reflect 'queued' (not stuck in 'fetching'!) while old lease unwinds, then run follow-up fetch + Jev ranking!
      gatedFeeds.delete('https://pause-resume.example/rss.xml');
      staticFeeds.set('https://pause-resume.example/rss.xml', () =>
        rssXml('Pause Resume', [
          {
            guid: 'resumed-live-1',
            url: 'https://pause-resume.example/live-1',
            title: 'Resumed Live Story',
            desc: 'Detailed resumed story body ready for SystemOne ranking.',
          },
        ]),
      );
      const patchResumeRes = await patchFeed({
        params: { id: 'lease-pause-resume' },
        request: new Request('http://localhost/api/feeds/lease-pause-resume', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof patchFeed>[0]);
      expect(patchResumeRes.status).toBe(200);
      const patchResumeJson = (await patchResumeRes.json()) as {
        health: { status: string; activeJob: { status: string } | null };
      };
      expect(patchResumeJson.health.status).toBe('queued');
      expect(patchResumeJson.health.activeJob?.status).toBe('queued');

      // Release all three old in-flight HTTP responses (200 with items, 500 error, and stale 200 from pre-pause lease)
      gatePauseSingle.release(
        rssXml('Pause Single', [
          {
            guid: 'paused-leak-1',
            url: 'https://pause-single.example/leak-1',
            title: 'Paused Stale Item',
            desc: 'Must be discarded on mid-lease pause.',
          },
        ]),
      );
      gatePauseBatch.release(
        new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' }),
      );
      gatePauseResume.release(
        rssXml('Pause Resume', [
          {
            guid: 'stale-pre-pause',
            url: 'https://pause-resume.example/stale',
            title: 'Stale Pre-Pause Item',
            desc: 'Must be discarded because its fetch log was canceled.',
          },
        ]),
      );

      await phase1Worker;
      await runDueJobs({ now: Date.now() + 20, maxJobs: 12 });

      expect(
        db
          .prepare('SELECT id FROM articles WHERE feed_id = ?')
          .pluck()
          .all('lease-pause-single'),
      ).toEqual(['art-pause-existing']);
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('lease-pause-batch-err'),
      ).toBe(0);
      expect(
        db
          .prepare('SELECT title, jev_score FROM articles WHERE feed_id = ?')
          .all('lease-pause-resume'),
      ).toEqual([{ title: 'Resumed Live Story', jev_score: 0.84 }]);
      expect(rankingCalls.map((c) => c.title)).toEqual(['Resumed Live Story']);
      expect(rankingCalls[0]?.endpoint).toBe(
        'https://api.typesafe.ai/v1/systemone',
      );

      // ---------------------------------------------------------------------------
      // Phase 2: Mid-lease URL EDIT under both SubQ (ranking-only, immediate items)
      // and Jev (full-text crawl + AI + ranking, supersedeProcessing follow-up)
      // ---------------------------------------------------------------------------
      rankingCalls.length = 0;
      process.env.SUBQ_API_KEY = 'test-subq-key';
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_provider', 'subq', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'subq', updated_at = excluded.updated_at`,
      ).run(Date.now());

      const subqEditNow = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('lease-url-subq', 'https://old-subq.example/rss.xml', 'Old SubQ Feed', 1, 0, ?, ?)`,
      ).run(subqEditNow, subqEditNow);

      const gateOldSubq = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      gatedFeeds.set('https://old-subq.example/rss.xml', gateOldSubq);
      staticFeeds.set('https://new-subq.example/rss.xml', () =>
        rssXml('New SubQ Feed', [
          {
            guid: 'new-subq-1',
            url: 'https://new-subq.example/post-1',
            title: 'New SubQ Ranked Post',
            desc: 'Fresh RSS content from the updated feed URL.',
          },
        ]),
      );

      const jobOldSubq = enqueueFeedFetch('lease-url-subq', {
        force: true,
        now: subqEditNow,
      });
      const subqWorker = runDueJobs({ now: subqEditNow + 5, maxJobs: 8 });
      await gateOldSubq.started;
      expect(getJob(jobOldSubq.id)?.status).toBe('processing');
      expect(getFeedHealth('lease-url-subq')?.status).toBe('fetching');

      // Edit URL while old lease is still actively 'processing'
      const subqUrlPatchRes = await patchFeed({
        params: { id: 'lease-url-subq' },
        request: new Request('http://localhost/api/feeds/lease-url-subq', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: 'https://new-subq.example/rss.xml',
            discover: false,
          }),
        }),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof patchFeed>[0]);
      expect(subqUrlPatchRes.status).toBe(200);
      const subqUrlPatchJson = (await subqUrlPatchRes.json()) as {
        health: {
          status: string;
          lastFetchStatus: string;
          activeJob: unknown;
        };
      };
      // Immediately 'healthy' despite old lease still unwinding and SubQ jev_process job queued!
      expect(subqUrlPatchJson.health).toMatchObject({
        status: 'healthy',
        lastFetchStatus: 'success',
        activeJob: null,
      });

      // Old URL resolves late with stale items -> must be discarded without touching new URL status or queuing SubQ
      gateOldSubq.release(
        rssXml('Old SubQ Feed', [
          {
            guid: 'old-subq-stale',
            url: 'https://old-subq.example/stale',
            title: 'Old SubQ Stale Post',
            desc: 'Must not be ingested or ranked.',
          },
        ]),
      );
      await subqWorker;
      await runDueJobs({ now: Date.now() + 20, maxJobs: 8 });

      expect(
        db
          .prepare('SELECT title, jev_score FROM articles WHERE feed_id = ?')
          .all('lease-url-subq'),
      ).toEqual([{ title: 'New SubQ Ranked Post', jev_score: 0.84 }]);
      expect(rankingCalls).toEqual([
        expect.objectContaining({
          endpoint: 'https://api.subq.ai/v1/systemone',
          model: 'subq-snap-preview',
          title: 'New SubQ Ranked Post',
        }),
      ]);
      expect(getFeedHealth('lease-url-subq')?.status).toBe('healthy');

      // Sub-case 2B: Switch back to 'jev' + enable AI + fetch_full_text = 1;
      // edit URL to an initially-empty feed (queues supersedeProcessing follow-up behind unwinding 410 lease)
      rankingCalls.length = 0;
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_provider', 'jev', ?), ('ai_enabled', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(Date.now(), Date.now());
      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-url-edit-jev' },
      });

      const jevEditNow = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('lease-url-jev-supersede', 'https://old-jev.example/rss.xml', 'Old Jev Feed', 1, 1, ?, ?)`,
      ).run(jevEditNow, jevEditNow);

      const gateOldJev = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      gatedFeeds.set('https://old-jev.example/rss.xml', gateOldJev);
      let newJevServeItems = false;
      staticFeeds.set('https://new-jev.example/rss.xml', () =>
        rssXml(
          'New Jev FullText Feed',
          newJevServeItems
            ? [
                {
                  guid: 'new-jev-ft-1',
                  url: 'https://new-jev.example/story-1',
                  title: 'New Jev FullText Story',
                  desc: 'Teaser summary.',
                },
              ]
            : [],
        ),
      );

      const jobOldJev = enqueueFeedFetch('lease-url-jev-supersede', {
        force: true,
        now: jevEditNow,
      });
      const jevEditWorker = runDueJobs({ now: jevEditNow + 5, maxJobs: 12 });
      await gateOldJev.started;
      expect(getJob(jobOldJev.id)?.status).toBe('processing');
      expect(getFeedHealth('lease-url-jev-supersede')?.status).toBe('fetching');

      const jevUrlPatchRes = await patchFeed({
        params: { id: 'lease-url-jev-supersede' },
        request: new Request(
          'http://localhost/api/feeds/lease-url-jev-supersede',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: 'https://new-jev.example/rss.xml',
              discover: false,
            }),
          },
        ),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof patchFeed>[0]);
      expect(jevUrlPatchRes.status).toBe(200);
      const jevUrlPatchJson = (await jevUrlPatchRes.json()) as {
        health: {
          status: string;
          activeJob: { id: string; status: string } | null;
        };
      };
      // Old lease's log is canceled, so health immediately drops 'fetching' and reports 'queued' for the superseding job!
      expect(jevUrlPatchJson.health.status).toBe('queued');
      expect(jevUrlPatchJson.health.activeJob?.status).toBe('queued');
      expect(jevUrlPatchJson.health.activeJob?.id).not.toBe(jobOldJev.id);

      // New URL now serves its story; old URL fails with permanent 410 Gone
      newJevServeItems = true;
      gateOldJev.release(
        new Response('Gone', { status: 410, statusText: 'Gone' }),
      );
      await jevEditWorker;
      for (let step = 0; step < 4; step++) {
        await runDueJobs({ now: Date.now() + 20 + step * 10, maxJobs: 12 });
      }

      expect(getFeedHealth('lease-url-jev-supersede')).toMatchObject({
        status: 'healthy',
        errorCount: 0,
        lastFetchStatus: 'success',
      });
      expect(rankingCalls).toEqual([
        expect.objectContaining({
          endpoint: 'https://api.typesafe.ai/v1/systemone',
          title: 'New Jev FullText Story',
          summary: expect.stringContaining('[from-full-text]'),
          contentExcerpt: expect.stringContaining('EXTRACTED_FULL_BODY'),
        }),
      ]);

      // ---------------------------------------------------------------------------
      // Phase 3: Mid-lease DELETION (single DELETE & batch delete) while active
      // ---------------------------------------------------------------------------
      rankingCalls.length = 0;
      const errorLogsBeforeDelete = Number(
        db.prepare('SELECT COUNT(*) FROM app_error_logs').pluck().get() || 0,
      );
      const delNow = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('lease-del-single', 'https://del-single.example/rss.xml', 'Delete Single', 1, 1, ?, ?),
                ('lease-del-batch', 'https://del-batch.example/rss.xml', 'Delete Batch', 1, 0, ?, ?)`,
      ).run(delNow, delNow, delNow, delNow);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES ('art-del-pre', 'lease-del-single', 'https://del-single.example/pre', 'Pre Delete', 'Body.', '<p>Body.</p>', ?, ?, ?)`,
      ).run(delNow, delNow, delNow);
      enqueueJevProcess('art-del-pre', {
        feedId: 'lease-del-single',
        now: delNow,
      });

      const gateDelSingle = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      const gateDelBatch = createDeferredResponse() as DeferredResponse & {
        wait: Promise<Response>;
      };
      gatedFeeds.set('https://del-single.example/rss.xml', gateDelSingle);
      gatedFeeds.set('https://del-batch.example/rss.xml', gateDelBatch);

      const jobDelSingle = enqueueFeedFetch('lease-del-single', {
        force: true,
        now: delNow,
      });
      const jobDelBatch = enqueueFeedFetch('lease-del-batch', {
        force: true,
        now: delNow + 1,
      });

      const delWorker = runDueJobs({ now: delNow + 5, maxJobs: 8 });
      await Promise.all([gateDelSingle.started, gateDelBatch.started]);
      expect(getJob(jobDelSingle.id)?.status).toBe('processing');
      expect(getJob(jobDelBatch.id)?.status).toBe('processing');

      const singleDelRes = await deleteFeed({
        params: { id: 'lease-del-single' },
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof deleteFeed>[0]);
      expect(singleDelRes.status).toBe(200);

      const batchDelRes = await batchFeeds({
        request: new Request('http://localhost/api/feeds/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'delete',
            feedIds: ['lease-del-batch'],
          }),
        }),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof batchFeeds>[0]);
      expect(batchDelRes.status).toBe(200);

      expect(getFeedHealth('lease-del-single')).toBeNull();
      expect(getFeedHealth('lease-del-batch')).toBeNull();
      expect(getJob(jobDelSingle.id)).toBeNull();
      expect(getJob(jobDelBatch.id)).toBeNull();

      // Release deleted feeds' in-flight HTTP calls (200 with items & 500 error)
      gateDelSingle.release(
        rssXml('Delete Single', [
          {
            guid: 'del-item-1',
            url: 'https://del-single.example/1',
            title: 'Deleted Feed Item',
            desc: 'Must not resurrect deleted feed or queue ranking.',
          },
        ]),
      );
      gateDelBatch.release(
        new Response('Server Error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );

      const delWorkerResult = await delWorker;
      expect(delWorkerResult).toMatchObject({
        completed: 0,
        retried: 0,
        failed: 0,
      });
      await runDueJobs({ now: Date.now() + 20, maxJobs: 8 });

      expect(rankingCalls).toHaveLength(0);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM articles WHERE feed_id IN ('lease-del-single', 'lease-del-batch')",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM feed_fetch_logs WHERE feed_id IN ('lease-del-single', 'lease-del-batch')",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE json_extract(payload, '$.feedId') IN ('lease-del-single', 'lease-del-batch')",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        Number(
          db.prepare('SELECT COUNT(*) FROM app_error_logs').pluck().get() || 0,
        ),
      ).toBe(errorLogsBeforeDelete);

      // ---------------------------------------------------------------------------
      // Phase 4: Feed Health Precedence across active/canceled leases & ranking jobs
      // disabled -> fetching -> error -> stale -> queued -> never -> healthy
      // ---------------------------------------------------------------------------
      const precNow = Date.now() + 100_000;
      const staleTs = precNow - 72 * 60 * 60 * 1_000;
      const freshTs = precNow - 2 * 60 * 1_000;

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_error, last_fetch_status, last_fetch_at, created_at, updated_at)
         VALUES ('prec-disabled', 'https://prec.example/disabled', 'Disabled', 0, 15, 3, 'Err', 'fetching', ?, ?, ?),
                ('prec-fetching', 'https://prec.example/fetching', 'Fetching', 1, 15, 2, 'Err', 'fetching', ?, ?, ?),
                ('prec-error-queued', 'https://prec.example/error', 'Error', 1, 15, 1, 'HTTP 429', 'error', ?, ?, ?),
                ('prec-stale-queued', 'https://prec.example/stale', 'Stale', 1, 15, 0, '', 'success', ?, ?, ?),
                ('prec-queued-canceled-lease', 'https://prec.example/queued', 'Queued', 1, 15, 0, '', 'never', NULL, ?, ?),
                ('prec-never-canceled-only', 'https://prec.example/never', 'Never', 1, 15, 0, '', 'never', ?, ?, ?),
                ('prec-healthy-with-jev', 'https://prec.example/healthy', 'Healthy', 1, 15, 0, '', 'success', ?, ?, ?)`,
      ).run(
        staleTs,
        precNow,
        precNow,
        staleTs,
        precNow,
        precNow,
        precNow,
        precNow,
        precNow,
        staleTs,
        precNow,
        precNow,
        precNow,
        precNow,
        freshTs,
        precNow,
        precNow,
        freshTs,
        precNow,
        precNow,
      );

      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
         VALUES ('prec-log-fetching', 'prec-fetching', 'fetching', ?, NULL, ?),
                ('prec-log-err-prev-ok', 'prec-error-queued', 'success', ?, ?, ?),
                ('prec-log-stale-ok', 'prec-stale-queued', 'success', ?, ?, ?),
                ('prec-log-queued-canceled', 'prec-queued-canceled-lease', 'canceled', ?, ?, ?),
                ('prec-log-never-canceled', 'prec-never-canceled-only', 'canceled', ?, ?, ?),
                ('prec-log-healthy-ok', 'prec-healthy-with-jev', 'success', ?, ?, ?)`,
      ).run(
        precNow - 50,
        precNow - 50,
        staleTs - 100,
        staleTs,
        staleTs - 100,
        staleTs - 100,
        staleTs,
        staleTs - 100,
        precNow - 80,
        precNow - 40,
        precNow - 80,
        freshTs - 100,
        freshTs,
        freshTs - 100,
        freshTs - 100,
        freshTs,
        freshTs - 100,
      );

      // Unwinding 'processing' lease on prec-queued-canceled-lease + superseding 'queued' job
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, started_at, created_at)
         VALUES ('prec-job-fetching', 'feed_fetch', 'processing', '{"feedId":"prec-fetching"}', 1, 4, ?, ?, ?),
                ('prec-job-err', 'feed_fetch', 'queued', '{"feedId":"prec-error-queued"}', 1, 4, ?, NULL, ?),
                ('prec-job-stale', 'feed_fetch', 'queued', '{"feedId":"prec-stale-queued"}', 0, 4, ?, NULL, ?),
                ('prec-job-unwinding', 'feed_fetch', 'processing', '{"feedId":"prec-queued-canceled-lease"}', 1, 4, ?, ?, ?),
                ('prec-job-superseding', 'feed_fetch', 'queued', '{"feedId":"prec-queued-canceled-lease","force":true,"supersedeProcessing":true}', 0, 4, ?, NULL, ?)`,
      ).run(
        precNow - 50,
        precNow - 50,
        precNow - 50,
        precNow + 300_000,
        precNow,
        precNow,
        precNow,
        precNow - 80,
        precNow - 80,
        precNow - 80,
        precNow - 20,
        precNow - 20,
      );

      // Active jev_process job on prec-healthy-with-jev must NOT turn feed health into 'fetching' or 'queued'
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES ('prec-healthy-art', 'prec-healthy-with-jev', 'https://prec.example/healthy/1', 'Healthy Art', 'Summary.', '<p>Summary.</p>', ?, ?, ?)`,
      ).run(freshTs, freshTs, freshTs);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES ('prec-jev-proc', 'jev_process', 'processing', '{"articleId":"prec-healthy-art","feedId":"prec-healthy-with-jev"}', 1, 4, ?, ?)`,
      ).run(precNow - 10, precNow - 10);

      const healthById = new Map(
        getAllFeedHealth(precNow).map((h) => [h.feedId, h]),
      );
      expect(healthById.get('prec-disabled')?.status).toBe('disabled');
      expect(healthById.get('prec-fetching')?.status).toBe('fetching');
      expect(healthById.get('prec-error-queued')).toMatchObject({
        status: 'error',
        stale: true,
        lastSuccessAt: staleTs,
      });
      expect(healthById.get('prec-stale-queued')?.status).toBe('stale');
      expect(healthById.get('prec-queued-canceled-lease')).toMatchObject({
        status: 'queued',
        activeJob: expect.objectContaining({
          id: 'prec-job-superseding',
          status: 'queued',
        }),
      });
      expect(healthById.get('prec-never-canceled-only')).toMatchObject({
        status: 'never',
        lastSuccessAt: null,
      });
      expect(healthById.get('prec-healthy-with-jev')).toMatchObject({
        status: 'healthy',
        activeJob: null,
      });

      // ---------------------------------------------------------------------------
      // Phase 5: Terminal article_crawl failure fallback handoff to AI + SystemOne
      // ranking, plus active crawl-lease pause/deletion guards
      // ---------------------------------------------------------------------------
      rankingCalls.length = 0;
      const fallbackNow = precNow + 50_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('crawl-fallback-active', 'https://crawl-fb.example/rss.xml', 'Crawl Fallback Active', 1, 1, ?, ?),
                ('crawl-fallback-paused', 'https://crawl-paused.example/rss.xml', 'Crawl Fallback Paused', 1, 1, ?, ?)`,
      ).run(fallbackNow, fallbackNow, fallbackNow, fallbackNow);

      staticFeeds.set('https://crawl-fb.example/rss.xml', () =>
        rssXml('Crawl Fallback Active', [
          {
            guid: 'fb-art-1',
            url: 'https://crawl-fb.example/404-story',
            title: 'Terminal Crawl Fallback Story',
            desc: 'Substantial RSS summary used when publisher crawl 404s permanently.',
          },
        ]),
      );
      staticFeeds.set('https://crawl-paused.example/rss.xml', () =>
        rssXml('Crawl Fallback Paused', [
          {
            guid: 'fb-paused-1',
            url: 'https://crawl-paused.example/404-paused',
            title: 'Paused Mid-Crawl Story',
            desc: 'Substantial RSS summary that must not trigger AI or ranking after pause.',
          },
        ]),
      );

      let markPausedCrawlStarted!: () => void;
      const pausedCrawlStarted = new Promise<void>((resolve) => {
        markPausedCrawlStarted = resolve;
      });
      let releasePausedCrawl!: () => void;
      const pausedCrawlGate = new Promise<void>((resolve) => {
        releasePausedCrawl = resolve;
      });

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => {
          if (url === 'https://crawl-fb.example/404-story') {
            return null;
          }
          if (url === 'https://crawl-paused.example/404-paused') {
            markPausedCrawlStarted();
            await pausedCrawlGate;
            return null;
          }
          return {
            title: 'Extracted Publisher Story',
            content: `<p>EXTRACTED_FULL_BODY from ${url} with detailed systems engineering benchmarks.</p>`,
            imageUrl: undefined,
          };
        },
      );

      enqueueFeedFetch('crawl-fallback-active', {
        force: true,
        now: fallbackNow,
      });
      enqueueFeedFetch('crawl-fallback-paused', {
        force: true,
        now: fallbackNow + 1,
      });

      const fallbackWorker = runDueJobs({ now: fallbackNow + 5, maxJobs: 16 });
      await pausedCrawlStarted;

      // Pause crawl-fallback-paused while its article_crawl lease is actively 'processing'
      const pauseCrawlRes = await patchFeed({
        params: { id: 'crawl-fallback-paused' },
        request: new Request(
          'http://localhost/api/feeds/crawl-fallback-paused',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
          },
        ),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof patchFeed>[0]);
      expect(pauseCrawlRes.status).toBe(200);

      releasePausedCrawl();
      await fallbackWorker;
      for (let step = 0; step < 3; step++) {
        await runDueJobs({
          now: fallbackNow + 50 + step * 10,
          maxJobs: 16,
        });
      }

      // Active feed's article failed crawl terminally (null -> permanent), fell back to RSS summary AI + Jev ranking!
      expect(rankingCalls).toContainEqual(
        expect.objectContaining({
          endpoint: 'https://api.typesafe.ai/v1/systemone',
          title: 'Terminal Crawl Fallback Story',
          summary: 'AI summary for Terminal Crawl Fallback Story',
        }),
      );
      expect(
        rankingCalls.some((call) => call.title === 'Paused Mid-Crawl Story'),
      ).toBe(false);
      // Paused feed's terminal crawl failure did NOT leak AI or ranking jobs!
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'processing') AND json_extract(payload, '$.feedId') = 'crawl-fallback-paused'",
          )
          .pluck()
          .get(),
      ).toBe(0);
    });
  },
);
