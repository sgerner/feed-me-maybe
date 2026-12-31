import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { encrypt } from '#lib/server/ai/crypto.ts';
import {
  createTestDb,
  insertTestFeed,
  type TestDbHandle,
} from '../db/test-db.ts';
import type { FetchResult } from './fetcher.ts';
import { commitFetchedFeedResult } from './ingester.ts';
import * as articleCrawlModule from './article-crawl.ts';

function seedActiveAiProvider(db: TestDbHandle['db'], now: number): void {
  const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
  db.prepare(
    `INSERT OR REPLACE INTO provider_configs (
      id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at
    ) VALUES (?, 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
  ).run('provider-analysis-test', creds.encrypted, creds.nonce, now, now);
}

describe('per-feed ignore_entry_updates ingestion behavior', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('fmm-ignore-entry-updates-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  beforeEach(() => {
    testDb.reset();
    vi.restoreAllMocks();
  });

  it('skips reconciliation for GUID-matched articles (zero revisions, zero AI jobs, no ranking change) while still ingesting new articles', () => {
    const db = testDb.db;
    const t0 = 1_780_000_000_000;
    seedActiveAiProvider(db, t0);

    const feedId = insertTestFeed(db, {
      id: 'feed-ignore-guid',
      url: 'https://noisy.example/rss.xml',
      title: 'Noisy News',
      ignoreEntryUpdates: true,
      now: t0,
    });

    const initialFetch: FetchResult = {
      success: true,
      items: [
        {
          guid: 'guid-1',
          url: 'https://noisy.example/story-1',
          title: 'Original Headline',
          author: 'Original Author',
          summary: 'Original summary paragraph.',
          content: '<p>Original full body content with details.</p>',
          categories: ['World', 'Politics'],
          publishedAt: new Date(t0 - 10_000),
        },
      ],
    };

    const first = commitFetchedFeedResult({
      feedId,
      fetchResult: initialFetch,
      startedAt: t0,
      now: t0,
    });
    expect(first.articlesNew).toBe(1);

    const storedInitial = db
      .prepare(
        `SELECT id, title, author, summary, content, categories,
                heuristic_score, combined_score, revision_count, content_updated_at
         FROM articles WHERE feed_id = ?`,
      )
      .get(feedId) as {
      id: string;
      title: string;
      author: string;
      summary: string;
      content: string;
      categories: string;
      heuristic_score: number;
      combined_score: number | null;
      revision_count: number;
      content_updated_at: number | null;
    };

    // Simulate completed AI analysis and custom ranking score, then clear initial AI jobs.
    db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata (
        id, article_id, summary, ai_relevance_score, quality_score, novelty_score,
        analysis_status, analysis_error, processed_at, created_at
      ) VALUES ('ai-meta-1', ?, 'Initial AI summary', 0.85, 0.9, 0.7, 'ready', '', ?, ?)`,
    ).run(storedInitial.id, t0, t0);
    db.prepare(
      'UPDATE articles SET heuristic_score = 72.5, combined_score = 78.0 WHERE id = ?',
    ).run(storedInitial.id);
    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();

    // Poll again via active fetch log (scheduled/manual poll path) with rewritten existing item + new item.
    const t1 = t0 + 60_000;
    const logId = 'log-ignore-guid-1';
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES (?, ?, 'fetching', ?, ?)`,
    ).run(logId, feedId, t1, t1);

    const secondFetch: FetchResult = {
      success: true,
      items: [
        {
          guid: 'guid-1',
          url: 'https://noisy.example/story-1',
          title: 'Clickbait Rewritten Headline',
          author: 'Edited Desk',
          summary: 'Truncated teaser.',
          content: '<p>Truncated body.</p>',
          categories: ['Sponsored'],
          publishedAt: new Date(t0 - 10_000),
        },
        {
          guid: 'guid-2',
          url: 'https://noisy.example/story-2',
          title: 'Brand New Story',
          author: 'Reporter',
          summary: 'Fresh article summary.',
          content: '<p>Fresh article content with plenty of text.</p>',
          categories: ['Tech'],
          publishedAt: new Date(t1 - 5_000),
        },
      ],
    };

    const second = commitFetchedFeedResult({
      feedId,
      fetchResult: secondFetch,
      startedAt: t1,
      logId,
      now: t1,
    });
    expect(second.articlesNew).toBe(1);

    // Existing article remains completely untouched.
    const storedAfter = db
      .prepare(
        `SELECT title, author, summary, content, categories,
                heuristic_score, combined_score, revision_count, content_updated_at
         FROM articles WHERE id = ?`,
      )
      .get(storedInitial.id);
    expect(storedAfter).toEqual({
      title: 'Original Headline',
      author: 'Original Author',
      summary: 'Original summary paragraph.',
      content: '<p>Original full body content with details.</p>',
      categories: storedInitial.categories,
      heuristic_score: 72.5,
      combined_score: 78.0,
      revision_count: 0,
      content_updated_at: null,
    });

    // Zero revisions recorded for the frozen article.
    const revisions = db
      .prepare(
        'SELECT COUNT(*) AS c FROM article_revisions WHERE article_id = ?',
      )
      .get(storedInitial.id) as { c: number };
    expect(revisions.c).toBe(0);

    // AI metadata was not invalidated.
    const aiMeta = db
      .prepare(
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(storedInitial.id);
    expect(aiMeta).toEqual({
      summary: 'Initial AI summary',
      analysis_status: 'ready',
      processed_at: t0,
    });

    // Only the newly ingested article got an ai_process job; matched article got zero.
    const queuedAiArticleIds = (
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') AS article_id FROM jobs WHERE type = 'ai_process'",
        )
        .all() as Array<{ article_id: string }>
    ).map((r) => r.article_id);
    expect(queuedAiArticleIds).not.toContain(storedInitial.id);
    expect(queuedAiArticleIds).toHaveLength(1);

    // Total article count is 2 (no duplicate created for guid-1, new guid-2 inserted).
    const totalCount = db
      .prepare('SELECT COUNT(*) AS c FROM articles WHERE feed_id = ?')
      .get(feedId) as { c: number };
    expect(totalCount.c).toBe(2);
  });

  it('skips reconciliation for deferred-matched articles (dedup_strategy = url / guidless) without logId', () => {
    const db = testDb.db;
    const t0 = 1_780_100_000_000;
    seedActiveAiProvider(db, t0);

    const feedId = insertTestFeed(db, {
      id: 'feed-ignore-deferred',
      url: 'https://deferred.example/rss.xml',
      title: 'Deferred Feed',
      dedupStrategy: 'url',
      ignoreEntryUpdates: true,
      now: t0,
    });

    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        items: [
          {
            url: 'https://deferred.example/post-1',
            title: 'First Snapshot Title',
            summary: 'First snapshot summary.',
            content: '<p>First snapshot full content.</p>',
            categories: [],
            publishedAt: new Date(t0 - 1_000),
          },
        ],
      },
      startedAt: t0,
      now: t0,
    });

    const initial = db
      .prepare('SELECT id FROM articles WHERE feed_id = ?')
      .get(feedId) as { id: string };
    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();

    const t1 = t0 + 30_000;
    const second = commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        items: [
          {
            url: 'https://deferred.example/post-1',
            title: 'Mutated Deferred Title',
            summary: 'Mutated summary.',
            content: '<p>Mutated body.</p>',
            categories: [],
            publishedAt: new Date(t0 - 1_000),
          },
          {
            url: 'https://deferred.example/post-2',
            title: 'Second Post',
            summary: 'Second summary.',
            content: '<p>Second body.</p>',
            categories: [],
            publishedAt: new Date(t1 - 1_000),
          },
        ],
      },
      startedAt: t1,
      now: t1,
    });
    expect(second.articlesNew).toBe(1);

    const after = db
      .prepare(
        'SELECT title, summary, content, revision_count FROM articles WHERE id = ?',
      )
      .get(initial.id);
    expect(after).toEqual({
      title: 'First Snapshot Title',
      summary: 'First snapshot summary.',
      content: '<p>First snapshot full content.</p>',
      revision_count: 0,
    });

    const revisions = db
      .prepare(
        'SELECT COUNT(*) AS c FROM article_revisions WHERE article_id = ?',
      )
      .get(initial.id) as { c: number };
    expect(revisions.c).toBe(0);

    const queuedAiIds = (
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') AS article_id FROM jobs WHERE type = 'ai_process'",
        )
        .all() as Array<{ article_id: string }>
    ).map((r) => r.article_id);
    expect(queuedAiIds).not.toContain(initial.id);
    expect(queuedAiIds).toHaveLength(1);
  });

  it('continues reconciling existing articles by default when ignore_entry_updates is disabled', () => {
    const db = testDb.db;
    const t0 = 1_780_200_000_000;

    const feedId = insertTestFeed(db, {
      id: 'feed-default-reconcile',
      url: 'https://normal.example/rss.xml',
      title: 'Normal Feed',
      now: t0,
    });

    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'norm-1',
            url: 'https://normal.example/story-1',
            title: 'Draft Title',
            summary: 'Draft summary.',
            content: '<p>Draft body content.</p>',
            categories: [],
            publishedAt: new Date(t0 - 1_000),
          },
        ],
      },
      startedAt: t0,
      now: t0,
    });

    const t1 = t0 + 30_000;
    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'norm-1',
            url: 'https://normal.example/story-1',
            title: 'Updated Title',
            summary: 'Updated summary.',
            content: '<p>Updated body content with much more detail.</p>',
            categories: [],
            publishedAt: new Date(t0 - 1_000),
          },
        ],
      },
      startedAt: t1,
      now: t1,
    });

    const updated = db
      .prepare('SELECT title, revision_count FROM articles WHERE feed_id = ?')
      .get(feedId) as { title: string; revision_count: number };
    expect(updated.title).toBe('Updated Title');
    expect(updated.revision_count).toBeGreaterThanOrEqual(1);
  });

  it('allows manual POST /api/articles/[id]/content extraction when ignore_entry_updates is enabled', async () => {
    const db = testDb.db;
    const t0 = 1_780_300_000_000;

    const feedId = insertTestFeed(db, {
      id: 'feed-ignore-manual-extract',
      url: 'https://frozen-extract.example/rss.xml',
      title: 'Frozen Extract Feed',
      ignoreEntryUpdates: true,
      now: t0,
    });

    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'trunc-1',
            url: 'https://frozen-extract.example/article-1',
            title: 'Truncated Story',
            summary: 'Short teaser.',
            content: '<p>Short teaser.</p>',
            categories: [],
            publishedAt: new Date(t0 - 1_000),
          },
        ],
      },
      startedAt: t0,
      now: t0,
    });

    const article = db
      .prepare('SELECT id FROM articles WHERE feed_id = ?')
      .get(feedId) as { id: string };

    vi.spyOn(
      articleCrawlModule,
      'fetchArticlePublisherOutcome',
    ).mockResolvedValue({
      extracted: {
        content:
          '<article><p>This is the full extracted publisher article body with complete paragraphs and details.</p></article>',
        title: 'Truncated Story',
        imageUrl: '',
      },
      failure: null,
    });

    const { POST } =
      await import('../../../routes/api/articles/[id]/content/+server.ts');
    const res = await POST({
      locals: { sessionId: 'session-test' },
      params: { id: article.id },
      request: new Request(
        `http://localhost/api/articles/${article.id}/content`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
      url: new URL(`http://localhost/api/articles/${article.id}/content`),
    } as Parameters<typeof POST>[0]);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: string };
    expect(body.content).toContain('full extracted publisher article body');
  });
});
