export const MAX_HIGHLIGHT_QUOTE_LENGTH = 4000;
export const MAX_HIGHLIGHT_CONTEXT_LENGTH = 64;
export const MAX_HIGHLIGHT_NOTE_LENGTH = 2000;
export const MAX_HIGHLIGHT_BODY_ORIGIN_LENGTH = 32;

export type HighlightReviewAction = 'keep' | 'sooner' | 'mute' | 'unmute';

export interface HighlightReviewSchedule {
  reviewCount: number;
  reviewIntervalDays: number;
  lastReviewedAt: number | null;
  nextReviewAt: number | null;
  reviewMuted: boolean;
}

export interface ArticleHighlight {
  id: string;
  articleId: string;
  quoteText: string;
  prefixText: string;
  suffixText: string;
  note: string;
  bodyOrigin: string;
  createdAt: number;
  updatedAt: number;
  reviewCount?: number;
  reviewIntervalDays?: number;
  lastReviewedAt?: number | null;
  nextReviewAt?: number | null;
  reviewMuted?: boolean;
}

export interface HighlightWithArticle extends ArticleHighlight {
  articleTitle: string;
  articleUrl: string;
  articlePublishedAt: number | null;
  feedId: string;
  feedTitle: string;
  articleTags: string[];
}

export type HighlightReviewItem = HighlightWithArticle &
  HighlightReviewSchedule;

export interface HighlightReviewQueueResult {
  highlights: HighlightReviewItem[];
  dueTotal: number;
  reviewedToday: number;
}

export interface HighlightFeedOption {
  id: string;
  title: string;
  count: number;
}

export interface HighlightListResult {
  highlights: HighlightWithArticle[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface ArticleMarkdownHighlight {
  quoteText: string;
  note?: string | null;
}

/**
 * Escapes raw angle brackets so plain-text user notes or quotes cannot inject
 * inline HTML or script tags when serialized into Markdown.
 */
export function escapeMarkdownPlainText(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
