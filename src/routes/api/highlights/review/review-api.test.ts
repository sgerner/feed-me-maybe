import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { replaceArticleTags } from '#lib/server/article-tags.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { REVIEW_DAY_MS } from '#lib/server/highlights.ts';
import { GET as getReviewQueue } from './+server.ts';
import { POST as postReviewAction } from '../[id]/review/+server.ts';

function insertReviewableHighlight(
  handle: TestDbHandle,
  row: {
    id: string;
    articleId: string;
    quoteText: string;
    note?: string;
    createdAt: number;
    nextReviewAt?: number | null;
    reviewMuted?: number;
    reviewCount?: number;
    reviewIntervalDays?: number;
    lastReviewedAt?: number | null;
  },
): void {
  handle.db
    .prepare(
      `INSERT INTO article_highlights (
         id, article_id, quote_text, prefix_text, suffix_text, note,
         body_origin, created_at, updated_at,
         review_count, review_interval_days, last_reviewed_at,
         next_review_at, review_muted
       ) VALUES (?, ?, ?, '', '', ?, 'feed', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.articleId,
      row.quoteText,
      row.note ?? '',
      row.createdAt,
      row.createdAt,
      row.reviewCount ?? 0,
      row.reviewIntervalDays ?? 1,
      row.lastReviewedAt ?? null,
      row.nextReviewAt === undefined ? row.createdAt : row.nextReviewAt,
      row.reviewMuted ?? 0,
    );
}

describe('Daily review API (/api/highlights/review and /api/highlights/[id]/review)', () => {
  let handle: TestDbHandle;
  let feedA: string;
  let articleA: string;

  beforeAll(() => {
    handle = createTestDb('feed-highlights-review-api-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
    feedA = insertTestFeed(handle.db, {
      id: 'feed-a',
      title: 'Systems Weekly',
      url: 'https://systems.example/rss',
    });
    articleA = insertTestArticle(handle.db, {
      id: 'art-a',
      feedId: feedA,
      title: 'Spaced Repetition for Readers',
      url: 'https://systems.example/spaced-repetition',
    });
    replaceArticleTags(articleA, ['Memory'], handle.db);

    const now = Date.now();
    for (let i = 1; i <= 7; i++) {
      insertReviewableHighlight(handle, {
        id: `hl-${i}`,
        articleId: articleA,
        quoteText: `Quote ${i}`,
        createdAt: now - (10 - i) * 1000,
        nextReviewAt: now - (10 - i) * 1000,
      });
    }
    // Future highlight (not due yet)
    insertReviewableHighlight(handle, {
      id: 'hl-future',
      articleId: articleA,
      quoteText: 'Not due yet',
      createdAt: now,
      nextReviewAt: now + REVIEW_DAY_MS,
    });
    // Muted highlight
    insertReviewableHighlight(handle, {
      id: 'hl-muted',
      articleId: articleA,
      quoteText: 'Muted quote',
      createdAt: now - 20_000,
      nextReviewAt: null,
      reviewMuted: 1,
    });
  });

  it('returns 401 when unauthenticated on GET and POST', async () => {
    const getRes = await getReviewQueue({
      url: new URL('http://localhost/api/highlights/review'),
      locals: { sessionId: null },
    } as never);
    expect(getRes.status).toBe(401);
    expect(await getRes.json()).toEqual({ error: 'Unauthorized' });

    const postRes = await postReviewAction({
      params: { id: 'hl-1' },
      request: new Request('http://localhost/api/highlights/hl-1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'keep' }),
      }),
      locals: { sessionId: null },
    } as never);
    expect(postRes.status).toBe(401);
    expect(await postRes.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 400 for invalid limit on GET /api/highlights/review', async () => {
    for (const bad of ['0', '-5', 'abc', '2.5']) {
      const res = await getReviewQueue({
        url: new URL(`http://localhost/api/highlights/review?limit=${bad}`),
        locals: { sessionId: 'sess-1' },
      } as never);
      expect(res.status).toBe(400);
    }
  });

  it('returns up to default 5 due highlights in ascending order with dueTotal and reviewedToday', async () => {
    const res = await getReviewQueue({
      url: new URL('http://localhost/api/highlights/review'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const payload = (await res.json()) as {
      highlights: Array<{
        id: string;
        articleTitle: string;
        feedTitle: string;
        articleTags: string[];
      }>;
      dueTotal: number;
      reviewedToday: number;
    };

    expect(payload.dueTotal).toBe(7);
    expect(payload.reviewedToday).toBe(0);
    expect(payload.highlights.map((h) => h.id)).toEqual([
      'hl-1',
      'hl-2',
      'hl-3',
      'hl-4',
      'hl-5',
    ]);
    expect(payload.highlights[0]).toMatchObject({
      articleTitle: 'Spaced Repetition for Readers',
      feedTitle: 'Systems Weekly',
      articleTags: ['Memory'],
    });

    // Respects custom limit up to max 20
    const customRes = await getReviewQueue({
      url: new URL('http://localhost/api/highlights/review?limit=25'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(customRes.status).toBe(200);
    const customPayload = (await customRes.json()) as {
      highlights: Array<{ id: string }>;
    };
    expect(customPayload.highlights).toHaveLength(7);
  });

  it('returns 400 on invalid body or action and 404 on unknown highlight ID for POST /api/highlights/[id]/review', async () => {
    const badJson = await postReviewAction({
      params: { id: 'hl-1' },
      request: new Request('http://localhost/api/highlights/hl-1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badJson.status).toBe(400);

    const badAction = await postReviewAction({
      params: { id: 'hl-1' },
      request: new Request('http://localhost/api/highlights/hl-1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'archive' }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badAction.status).toBe(400);

    const notFound = await postReviewAction({
      params: { id: 'hl-does-not-exist' },
      request: new Request(
        'http://localhost/api/highlights/hl-does-not-exist/review',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'keep' }),
        },
      ),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(notFound.status).toBe(404);
  });

  it('updates review schedule on keep, sooner, and mute and removes reviewed items from due queue', async () => {
    const keepRes = await postReviewAction({
      params: { id: 'hl-1' },
      request: new Request('http://localhost/api/highlights/hl-1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'keep' }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(keepRes.status).toBe(200);
    const keepBody = (await keepRes.json()) as {
      highlight: {
        id: string;
        reviewCount: number;
        reviewIntervalDays: number;
        reviewMuted: boolean;
        nextReviewAt: number;
      };
    };
    expect(keepBody.highlight).toMatchObject({
      id: 'hl-1',
      reviewCount: 1,
      reviewIntervalDays: 2,
      reviewMuted: false,
    });
    expect(keepBody.highlight.nextReviewAt).toBeGreaterThan(Date.now());

    const soonerRes = await postReviewAction({
      params: { id: 'hl-2' },
      request: new Request('http://localhost/api/highlights/hl-2/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sooner' }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(soonerRes.status).toBe(200);
    const soonerBody = (await soonerRes.json()) as {
      highlight: {
        id: string;
        reviewCount: number;
        reviewIntervalDays: number;
        reviewMuted: boolean;
      };
    };
    expect(soonerBody.highlight).toMatchObject({
      id: 'hl-2',
      reviewCount: 1,
      reviewIntervalDays: 1,
      reviewMuted: false,
    });

    const muteRes = await postReviewAction({
      params: { id: 'hl-3' },
      request: new Request('http://localhost/api/highlights/hl-3/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'mute' }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(muteRes.status).toBe(200);
    const muteBody = (await muteRes.json()) as {
      highlight: {
        id: string;
        reviewMuted: boolean;
        nextReviewAt: number | null;
      };
    };
    expect(muteBody.highlight).toMatchObject({
      id: 'hl-3',
      reviewMuted: true,
      nextReviewAt: null,
    });

    const queueRes = await getReviewQueue({
      url: new URL('http://localhost/api/highlights/review'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(queueRes.status).toBe(200);
    const queue = (await queueRes.json()) as {
      highlights: Array<{ id: string }>;
      dueTotal: number;
      reviewedToday: number;
    };
    expect(queue.dueTotal).toBe(4);
    expect(queue.reviewedToday).toBe(3);
    expect(queue.highlights.map((h) => h.id)).toEqual([
      'hl-4',
      'hl-5',
      'hl-6',
      'hl-7',
    ]);
  });
});
