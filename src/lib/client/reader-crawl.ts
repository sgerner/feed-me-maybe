export const OFFLINE_FULL_TEXT_NOTICE =
  'Full-text fetching requires an internet connection.';

export type ArticleUpdatedEventDetail = {
  articleId: string;
  feedId: string | null;
  crawlStatus: 'completed' | 'failed';
  upgraded: boolean;
  content?: string | null;
  imageUrl?: string | null;
  error?: string | null;
  retryable?: boolean;
};

export function parseArticleUpdatedPayload(
  raw: string,
): ArticleUpdatedEventDetail | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const articleId =
      typeof parsed.articleId === 'string' ? parsed.articleId.trim() : '';
    if (!articleId || articleId.length > 128) {
      return null;
    }
    const crawlStatus =
      parsed.crawlStatus === 'completed' || parsed.crawlStatus === 'failed'
        ? parsed.crawlStatus
        : parsed.status === 'failed'
          ? 'failed'
          : parsed.status === 'upgraded' || parsed.status === 'unchanged'
            ? 'completed'
            : null;
    if (!crawlStatus) {
      return null;
    }
    return {
      articleId,
      feedId:
        typeof parsed.feedId === 'string' && parsed.feedId.length <= 128
          ? parsed.feedId
          : null,
      crawlStatus,
      upgraded: parsed.upgraded === true,
      content: typeof parsed.content === 'string' ? parsed.content : null,
      imageUrl: typeof parsed.imageUrl === 'string' ? parsed.imageUrl : null,
      error: typeof parsed.error === 'string' ? parsed.error : null,
      ...(typeof parsed.retryable === 'boolean'
        ? { retryable: parsed.retryable }
        : {}),
    };
  } catch {
    return null;
  }
}

export function formatFullTextFetchError(
  error: unknown,
  fallback = 'Could not load full article text.',
): string {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return OFFLINE_FULL_TEXT_NOTICE;
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}
