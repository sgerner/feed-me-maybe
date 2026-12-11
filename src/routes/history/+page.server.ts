import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import {
  parseHistoryDateRange,
  parseHistorySort,
  resolveHistoryDateBounds,
  sanitizeHistoryDateInput,
} from '#lib/history-filters.ts';
import { listHistoryArticles } from '#lib/server/history.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const feedId = url.searchParams.get('feedId')?.trim() || '';
  const category = normalizeCategory(url.searchParams.get('category'));
  const range = parseHistoryDateRange(url.searchParams.get('range'));
  const from =
    range === 'custom'
      ? sanitizeHistoryDateInput(url.searchParams.get('from'))
      : '';
  const to =
    range === 'custom'
      ? sanitizeHistoryDateInput(url.searchParams.get('to'))
      : '';
  const sort = parseHistorySort(url.searchParams.get('sort'));
  const snapshotAt = Date.now();
  const { readAfter, readBefore, invalidCustomRange, incompleteCustomRange } =
    resolveHistoryDateBounds({
      range,
      from,
      to,
      now: snapshotAt,
    });

  const result = invalidCustomRange
    ? {
        articles: [],
        page,
        totalPages: 1,
        totalArticles: 0,
        hasMore: false,
        nextCursor: null,
        snapshotAt,
        snapshotRevision: undefined,
      }
    : listHistoryArticles({
        page,
        limit: 25,
        snapshotAt,
        feedId: feedId || undefined,
        category: category || undefined,
        readAfter,
        readBefore,
        sort,
      });

  return {
    articles: result.articles,
    page: result.page,
    totalPages: result.totalPages,
    totalArticles: result.totalArticles,
    initialHasMore: result.hasMore,
    nextCursor: result.nextCursor,
    snapshotAt: result.snapshotAt,
    snapshotRevision: result.snapshotRevision,
    feedId,
    category,
    range,
    from,
    to,
    sort,
    readAfter,
    readBefore,
    invalidCustomRange,
    incompleteCustomRange,
  };
};
