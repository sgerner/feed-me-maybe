import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '#lib/server/db/index.ts';
import { initializeDatabase } from '#lib/server/db/migrate.ts';
import { updateArticleExtractedContent } from '#lib/server/feed/article-crawl.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { listHistoryArticles } from '#lib/server/history.ts';
import { queryGlobalArticlePage } from '#lib/server/ranking.ts';
import { searchArticles } from '#lib/server/search.ts';
import { buildOfflineArticlePayload } from '#lib/offline/data-envelope.ts';
import { load as loadReaderPage } from '../../routes/articles/[id]/+page.server.ts';
import { load as loadSavedPage } from '../../routes/saved/+page.server.ts';

function repeatWords(count: number, word = 'signal'): string {
  return Array.from({ length: count }, (_, idx) => `${word}${idx}`).join(' ');
}

describe('stored reading_time_minutes persistence and queries', () => {
  let tempDir: string;
  let originalDatabasePath: string | undefined;

  beforeEach(() => {
    originalDatabasePath = process.env.DATABASE_PATH;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmm-reading-time-'));
    process.env.DATABASE_PATH = path.join(tempDir, 'test.db');
    closeDb();
    initializeDatabase();
  });

  afterEach(() => {
    closeDb();
    if (originalDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = originalDatabasePath;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('persists reading_time_minutes on full-text insert, suppresses summary stubs, updates on crawl, and returns across queries', async () => {
    const db = getDb();
    db.exec('DELETE FROM articles; DELETE FROM feeds;');
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('rt-feed', 'https://rt-reading-time-test.example/rss', 'RT Feed', 1, ?, ?)`,
    ).run(now, now);

    const fullHtml = `<p>${repeatWords(460, 'essay')}</p><p>${repeatWords(220, 'detail')}</p>`;
    // 680 words / 225 = 3.022 -> ceil = 4 min
    const summaryStubHtml = `<p>${repeatWords(120, 'teaser')}...</p>`;

    commitFetchedFeedResult({
      feedId: 'rt-feed',
      fetchResult: {
        success: true,
        notModified: false,
        title: 'RT Feed',
        items: [
          {
            guid: 'rt-full-guid',
            url: 'https://rt.example/full',
            title: 'Full Essay Article',
            author: 'Author A',
            summary: 'Brief excerpt',
            content: fullHtml,
            bodyOrigin: 'full',
            categories: ['tech'],
            publishedAt: new Date(now - 60_000),
          },
          {
            guid: 'rt-stub-guid',
            url: 'https://rt.example/stub',
            title: 'Summary Stub Article',
            author: 'Author B',
            summary: 'Teaser excerpt...',
            content: summaryStubHtml,
            bodyOrigin: 'summary',
            categories: ['tech'],
            publishedAt: new Date(now - 120_000),
          },
        ],
      },
    });

    const fullRow = db
      .prepare(
        'SELECT id, body_origin, reading_time_minutes FROM articles WHERE guid = ?',
      )
      .get('rt-full-guid') as {
      id: string;
      body_origin: string;
      reading_time_minutes: number | null;
    };
    const stubRow = db
      .prepare(
        'SELECT id, body_origin, reading_time_minutes FROM articles WHERE guid = ?',
      )
      .get('rt-stub-guid') as {
      id: string;
      body_origin: string;
      reading_time_minutes: number | null;
    };

    expect(fullRow.body_origin).toBe('full');
    expect(fullRow.reading_time_minutes).toBe(4);
    expect(stubRow.body_origin).toBe('summary');
    expect(stubRow.reading_time_minutes).toBeNull();

    // Full-text crawl upgrades the stub to body_origin = 'crawled' and populates reading_time_minutes
    const crawledHtml = `<article><p>${repeatWords(900, 'crawled')}</p><p>${repeatWords(225, 'more')}</p></article>`;
    // 1125 words / 225 = 5 min
    const updated = updateArticleExtractedContent(
      stubRow.id,
      { content: crawledHtml, now: now + 1000 },
      db,
    );
    expect(updated).toBe(true);

    const upgradedStub = db
      .prepare(
        'SELECT body_origin, reading_time_minutes FROM articles WHERE id = ?',
      )
      .get(stubRow.id) as {
      body_origin: string;
      reading_time_minutes: number | null;
    };
    expect(upgradedStub).toEqual({
      body_origin: 'crawled',
      reading_time_minutes: 5,
    });

    // Global stream query returns reading_time_minutes without selecting content
    const streamPage = queryGlobalArticlePage(db, {
      sort: 'newest',
      limit: 10,
    });
    const streamFull = streamPage.articles.find(
      (a) => a.id === fullRow.id,
    ) as Record<string, unknown>;
    const streamStub = streamPage.articles.find(
      (a) => a.id === stubRow.id,
    ) as Record<string, unknown>;
    expect(streamFull.reading_time_minutes).toBe(4);
    expect(streamStub.reading_time_minutes).toBe(5);
    expect(streamFull).not.toHaveProperty('content');

    // Search query returns readingTimeMinutes
    const searchRes = searchArticles({ query: 'Essay' });
    expect(searchRes.articles[0]?.readingTimeMinutes).toBe(4);

    // Saved and history queries return reading_time_minutes
    db.prepare(
      'UPDATE articles SET saved = 1, saved_at = ?, read = 1, read_at = ? WHERE id = ?',
    ).run(now, now, fullRow.id);

    const savedData = (await loadSavedPage({
      locals: { sessionId: 'test-session' },
      url: new URL('http://localhost/saved'),
      request: new Request('http://localhost/saved'),
    } as never)) as {
      articles: Array<{ id: string; reading_time_minutes?: number | null }>;
    };
    expect(
      savedData.articles.find((a) => a.id === fullRow.id)?.reading_time_minutes,
    ).toBe(4);

    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(fullRow.id);
    const historyRes = listHistoryArticles({ limit: 10 });
    expect(
      historyRes.articles.find((a) => a.id === fullRow.id)
        ?.reading_time_minutes,
    ).toBe(4);

    // Reader page loader returns reading_time_minutes
    const readerData = (await loadReaderPage({
      params: { id: stubRow.id },
      locals: { sessionId: 'test-session' },
      url: new URL(`http://localhost/articles/${stubRow.id}`),
      request: new Request(`http://localhost/articles/${stubRow.id}`),
    } as never)) as { article: { reading_time_minutes?: number | null } };
    expect(readerData.article.reading_time_minutes).toBe(5);

    // Offline data envelope preserves reading_time_minutes
    const envelope = buildOfflineArticlePayload({
      id: stubRow.id,
      url: 'https://rt.example/stub',
      title: 'Summary Stub Article',
      reading_time_minutes: 5,
    });
    expect(envelope.reading_time_minutes).toBe(5);
  });
});
