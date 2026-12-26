import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { replaceArticleTags } from '#lib/server/article-tags.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  computeNextReviewSchedule,
  createArticleHighlight,
  HighlightError,
  listAllHighlights,
  listDueHighlights,
  listHighlightFilterOptions,
  MAX_REVIEW_INTERVAL_DAYS,
  REVIEW_DAY_MS,
  reviewHighlight,
} from '#lib/server/highlights.ts';

function insertHighlightRow(
  handle: TestDbHandle,
  row: {
    id: string;
    articleId: string;
    quoteText: string;
    note?: string;
    createdAt: number;
  },
): void {
  handle.db
    .prepare(
      `INSERT INTO article_highlights (
         id, article_id, quote_text, prefix_text, suffix_text, note,
         body_origin, created_at, updated_at
       ) VALUES (?, ?, ?, '', '', ?, 'feed', ?, ?)`,
    )
    .run(
      row.id,
      row.articleId,
      row.quoteText,
      row.note ?? '',
      row.createdAt,
      row.createdAt,
    );
}

describe('listAllHighlights and listHighlightFilterOptions', () => {
  let handle: TestDbHandle;
  let feedA: string;
  let feedB: string;
  let articleA1: string;
  let articleA2: string;
  let articleB1: string;

  beforeAll(() => {
    handle = createTestDb('feed-highlights-list-');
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
    feedB = insertTestFeed(handle.db, {
      id: 'feed-b',
      title: 'Design Notes',
      url: 'https://design.example/rss',
    });

    articleA1 = insertTestArticle(handle.db, {
      id: 'art-a1',
      feedId: feedA,
      title: 'SQLite Indexing Deep Dive',
      url: 'https://systems.example/sqlite-indexing',
    });
    articleA2 = insertTestArticle(handle.db, {
      id: 'art-a2',
      feedId: feedA,
      title: '100% Practical Caching',
      url: 'https://systems.example/caching',
    });
    articleB1 = insertTestArticle(handle.db, {
      id: 'art-b1',
      feedId: feedB,
      title: 'Typography for Longform',
      url: 'https://design.example/typography',
    });

    replaceArticleTags(articleA1, ['SQLite', 'Performance'], handle.db);
    replaceArticleTags(articleB1, ['Design', 'Performance'], handle.db);

    insertHighlightRow(handle, {
      id: 'hl-1',
      articleId: articleA1,
      quoteText: 'Covering indexes avoid extra table lookups.',
      note: 'Check query plans with EXPLAIN QUERY PLAN.',
      createdAt: 1000,
    });
    insertHighlightRow(handle, {
      id: 'hl-2',
      articleId: articleB1,
      quoteText: 'Measure line length in characters, not pixels.',
      note: 'Great typography tip for reader mode.',
      createdAt: 2000,
    });
    insertHighlightRow(handle, {
      id: 'hl-3',
      articleId: articleA2,
      quoteText: 'Cache invalidation is 100% harder than expected.',
      note: 'Watch out for stale_keys.',
      createdAt: 2000,
    });
    insertHighlightRow(handle, {
      id: 'hl-4',
      articleId: articleA1,
      quoteText: 'Composite indexes follow leftmost prefix rules.',
      note: '',
      createdAt: 3000,
    });
  });

  it('orders highlights across articles by created_at DESC, id DESC with article and feed metadata', () => {
    const result = listAllHighlights({}, handle.db);

    expect(result.total).toBe(4);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.highlights.map((h) => h.id)).toEqual([
      'hl-4',
      'hl-3',
      'hl-2',
      'hl-1',
    ]);
    expect(result.highlights[0]).toMatchObject({
      id: 'hl-4',
      articleId: articleA1,
      articleTitle: 'SQLite Indexing Deep Dive',
      articleUrl: 'https://systems.example/sqlite-indexing',
      feedId: feedA,
      feedTitle: 'Systems Weekly',
      articleTags: ['SQLite', 'Performance'],
    });
  });

  it('filters by keyword across quote_text, note, and article title and escapes LIKE wildcards', () => {
    // Matches quote_text
    expect(
      listAllHighlights({ q: 'leftmost prefix' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-4']);

    // Matches note (case-insensitive)
    expect(
      listAllHighlights({ q: 'explain query plan' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-1']);

    // Matches article title
    expect(
      listAllHighlights({ q: 'Typography' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-2']);

    // Literal '%' and '_' must not act as wildcards
    expect(
      listAllHighlights({ q: '100%' }, handle.db).highlights.map((h) => h.id),
    ).toEqual(['hl-3']);
    expect(
      listAllHighlights({ q: 'stale_keys' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-3']);
    expect(
      listAllHighlights({ q: 'staleXkeys' }, handle.db).highlights,
    ).toEqual([]);
  });

  it('filters by feedId and normalized tag without duplicating multi-tag articles', () => {
    const byFeed = listAllHighlights({ feedId: feedA }, handle.db);
    expect(byFeed.total).toBe(3);
    expect(byFeed.highlights.map((h) => h.id)).toEqual([
      'hl-4',
      'hl-3',
      'hl-1',
    ]);

    const byTag = listAllHighlights({ tag: '  PERFORMANCE ' }, handle.db);
    expect(byTag.total).toBe(3);
    expect(byTag.highlights.map((h) => h.id)).toEqual(['hl-4', 'hl-2', 'hl-1']);

    const combined = listAllHighlights(
      { feedId: feedA, tag: 'sqlite', q: 'lookup' },
      handle.db,
    );
    expect(combined.total).toBe(1);
    expect(combined.highlights.map((h) => h.id)).toEqual(['hl-1']);
  });

  it('paginates deterministically with cursor and rejects malformed cursors', () => {
    const page1 = listAllHighlights({ limit: 2 }, handle.db);
    expect(page1.total).toBe(4);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.highlights.map((h) => h.id)).toEqual(['hl-4', 'hl-3']);

    const page2 = listAllHighlights(
      { limit: 2, cursor: page1.nextCursor ?? undefined },
      handle.db,
    );
    expect(page2.total).toBe(4);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.highlights.map((h) => h.id)).toEqual(['hl-2', 'hl-1']);

    expect(() =>
      listAllHighlights({ cursor: 'not-a-valid-cursor' }, handle.db),
    ).toThrow(HighlightError);
  });

  it('lists distinct feed and tag filter options with accurate highlight counts', () => {
    const options = listHighlightFilterOptions(handle.db);
    expect(options.feeds).toEqual([
      { id: feedB, title: 'Design Notes', count: 1 },
      { id: feedA, title: 'Systems Weekly', count: 3 },
    ]);
    expect(options.tags).toEqual([
      { tag: 'Performance', normalizedTag: 'performance', count: 3 },
      { tag: 'SQLite', normalizedTag: 'sqlite', count: 2 },
      { tag: 'Design', normalizedTag: 'design', count: 1 },
    ]);
  });
});

describe('spaced daily review scheduler', () => {
  let handle: TestDbHandle;
  let feedA: string;
  let articleA: string;

  beforeAll(() => {
    handle = createTestDb('feed-highlights-review-');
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
      title: 'Memory Systems',
      url: 'https://systems.example/memory',
    });
  });

  it('schedules newly created highlights for one day after creation', () => {
    const created = createArticleHighlight(
      articleA,
      { quoteText: 'Spaced repetition compounds retention.' },
      handle.db,
    );

    expect(created.reviewCount).toBe(0);
    expect(created.reviewIntervalDays).toBe(1);
    expect(created.lastReviewedAt).toBeNull();
    expect(created.reviewMuted).toBe(false);
    expect(created.nextReviewAt).toBe(created.createdAt + REVIEW_DAY_MS);

    // Not due immediately
    expect(
      listDueHighlights({ now: created.createdAt }, handle.db).dueTotal,
    ).toBe(0);
    // Due after 1 day
    const due = listDueHighlights(
      { now: created.createdAt + REVIEW_DAY_MS },
      handle.db,
    );
    expect(due.dueTotal).toBe(1);
    expect(due.highlights.map((h) => h.id)).toEqual([created.id]);
  });

  it('doubles review interval on keep up to 180-day cap and resets to 1 day on sooner', () => {
    const created = createArticleHighlight(
      articleA,
      { quoteText: 'Exponential backoff quote' },
      handle.db,
    );

    const expectedIntervals = [2, 4, 8, 16, 32, 64, 128, 180, 180];
    let now = created.createdAt + REVIEW_DAY_MS;

    for (let i = 0; i < expectedIntervals.length; i++) {
      const updated = reviewHighlight(created.id, 'keep', handle.db, now);
      const expectedDays = expectedIntervals[i]!;
      expect(updated.reviewCount).toBe(i + 1);
      expect(updated.reviewIntervalDays).toBe(expectedDays);
      expect(updated.lastReviewedAt).toBe(now);
      expect(updated.nextReviewAt).toBe(now + expectedDays * REVIEW_DAY_MS);
      expect(updated.reviewMuted).toBe(false);
      now = updated.nextReviewAt!;
    }

    // Verify pure helper cap directly
    expect(
      computeNextReviewSchedule(
        { reviewCount: 10, reviewIntervalDays: MAX_REVIEW_INTERVAL_DAYS },
        'keep',
        now,
      ).reviewIntervalDays,
    ).toBe(180);

    // A repeat submission before the next due date must not advance anything.
    expect(() =>
      reviewHighlight(created.id, 'keep', handle.db, now - 5000),
    ).toThrow('Highlight is not due for review');

    // Sooner resets interval to 1 day and increments review_count
    const soonerNow = now + 180 * REVIEW_DAY_MS;
    const reset = reviewHighlight(created.id, 'sooner', handle.db, soonerNow);
    expect(reset.reviewCount).toBe(expectedIntervals.length + 1);
    expect(reset.reviewIntervalDays).toBe(1);
    expect(reset.lastReviewedAt).toBe(soonerNow);
    expect(reset.nextReviewAt).toBe(soonerNow + REVIEW_DAY_MS);
    expect(reset.reviewMuted).toBe(false);
  });

  it('excludes muted highlights from due queue while keeping them in listAllHighlights', () => {
    const created = createArticleHighlight(
      articleA,
      { quoteText: 'Low value highlight' },
      handle.db,
    );
    const reviewNow = created.createdAt + REVIEW_DAY_MS;
    const muted = reviewHighlight(created.id, 'mute', handle.db, reviewNow);

    expect(muted.reviewMuted).toBe(true);
    expect(muted.lastReviewedAt).toBe(reviewNow);
    expect(muted.nextReviewAt).toBeNull();

    // Excluded from due queue even far in the future
    const queue = listDueHighlights(
      { now: reviewNow + 365 * REVIEW_DAY_MS },
      handle.db,
    );
    expect(queue.dueTotal).toBe(0);
    expect(queue.highlights).toEqual([]);

    // Still present in All Highlights
    const all = listAllHighlights({}, handle.db);
    expect(all.total).toBe(1);
    expect(all.highlights[0]?.id).toBe(created.id);
  });

  it('orders due queue by next_review_at ASC, created_at ASC, id ASC and counts dueTotal and reviewedToday', () => {
    const baseNow = Date.UTC(2026, 5, 10, 12, 0, 0);
    const insertDue = (
      id: string,
      createdAt: number,
      nextReviewAt: number | null,
      reviewMuted = 0,
      lastReviewedAt: number | null = null,
    ) => {
      handle.db
        .prepare(
          `INSERT INTO article_highlights (
             id, article_id, quote_text, prefix_text, suffix_text, note,
             body_origin, created_at, updated_at,
             review_count, review_interval_days, last_reviewed_at,
             next_review_at, review_muted
           ) VALUES (?, ?, ?, '', '', '', 'feed', ?, ?, 0, 1, ?, ?, ?)`,
        )
        .run(
          id,
          articleA,
          `Quote ${id}`,
          createdAt,
          createdAt,
          lastReviewedAt,
          nextReviewAt,
          reviewMuted,
        );
    };

    insertDue('hl-c', 2000, 1000);
    insertDue('hl-a', 1000, 1000);
    insertDue('hl-b', 1000, 1000);
    insertDue('hl-earliest', 5000, 500);
    insertDue('hl-future', 1000, baseNow + REVIEW_DAY_MS, 0, baseNow - 1000);
    insertDue('hl-muted', 100, null, 1, baseNow - 500);

    const queue = listDueHighlights({ limit: 3, now: baseNow }, handle.db);
    expect(queue.dueTotal).toBe(4);
    expect(queue.reviewedToday).toBe(2);
    expect(queue.highlights.map((h) => h.id)).toEqual([
      'hl-earliest',
      'hl-a',
      'hl-b',
    ]);

    const fullQueue = listDueHighlights({ limit: 10, now: baseNow }, handle.db);
    expect(fullQueue.highlights.map((h) => h.id)).toEqual([
      'hl-earliest',
      'hl-a',
      'hl-b',
      'hl-c',
    ]);
  });

  it('undoes a mute with unmute, and only for muted highlights', () => {
    const created = createArticleHighlight(
      articleA,
      { quoteText: 'Muted by mistake' },
      handle.db,
    );
    const due = created.createdAt + REVIEW_DAY_MS;
    expect(() => reviewHighlight(created.id, 'unmute', handle.db, due)).toThrow(
      'Highlight is not muted',
    );
    reviewHighlight(created.id, 'mute', handle.db, due);
    const resumed = reviewHighlight(created.id, 'unmute', handle.db, due + 1);
    expect(resumed.reviewMuted).toBe(false);
    expect(
      listDueHighlights({ now: due + 1 }, handle.db).highlights,
    ).toHaveLength(1);
  });

  it('rejects invalid review actions and unknown highlight IDs', () => {
    expect(() => reviewHighlight('missing-id', 'keep', handle.db)).toThrow(
      HighlightError,
    );
    expect(() => reviewHighlight('missing-id', 'invalid', handle.db)).toThrow(
      HighlightError,
    );
  });
});
