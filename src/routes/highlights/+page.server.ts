import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { normalizeArticleTagLabel } from '#lib/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  DEFAULT_HIGHLIGHTS_PAGE_LIMIT,
  getHighlightReviewSummary,
  listAllHighlights,
  listHighlightFilterOptions,
} from '#lib/server/highlights.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const q = (url.searchParams.get('q') ?? '').trim();
  const feedId = (url.searchParams.get('feedId') ?? '').trim();
  const tag = normalizeArticleTagLabel(url.searchParams.get('tag') ?? '');

  const result = listAllHighlights(
    {
      q: q || undefined,
      feedId: feedId || undefined,
      tag: tag || undefined,
      limit: DEFAULT_HIGHLIGHTS_PAGE_LIMIT,
    },
    db,
  );
  const filterOptions = listHighlightFilterOptions(db);
  const reviewSummary = getHighlightReviewSummary(db);

  return {
    highlights: result.highlights,
    total: result.total,
    hasMore: result.hasMore,
    nextCursor: result.nextCursor,
    filters: {
      q,
      feedId,
      tag,
    },
    feeds: filterOptions.feeds,
    tags: filterOptions.tags,
    dueReviewCount: reviewSummary.dueTotal,
    reviewedToday: reviewSummary.reviewedToday,
  };
};
