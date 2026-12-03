export const OFFLINE_FULL_TEXT_NOTICE =
  'You are offline. Reconnect to fetch full article text from the publisher.';

export type ArticleUpdatedEventDetail = {
  articleId: string;
  feedId: string | null;
  status: 'upgraded' | 'unchanged' | 'failed';
  upgraded: boolean;
  forced?: boolean;
  content?: string;
  imageUrl?: string;
  error?: string;
};

export function parseArticleUpdatedPayload(
  raw: unknown,
): ArticleUpdatedEventDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.articleId !== 'string' ||
    candidate.articleId.length === 0 ||
    candidate.articleId.length > 128
  ) {
    return null;
  }

  const status =
    candidate.status === 'upgraded' ||
    candidate.status === 'unchanged' ||
    candidate.status === 'failed'
      ? candidate.status
      : candidate.upgraded === true
        ? 'upgraded'
        : null;
  if (!status) return null;

  return {
    articleId: candidate.articleId,
    feedId: typeof candidate.feedId === 'string' ? candidate.feedId : null,
    status,
    upgraded: Boolean(candidate.upgraded || status === 'upgraded'),
    ...(candidate.forced === true ? { forced: true } : {}),
    ...(typeof candidate.content === 'string'
      ? { content: candidate.content }
      : {}),
    ...(typeof candidate.imageUrl === 'string'
      ? { imageUrl: candidate.imageUrl }
      : {}),
    ...(typeof candidate.error === 'string' ? { error: candidate.error } : {}),
  };
}

export function formatFullTextFetchError(
  error: unknown,
  online: boolean = typeof navigator === 'undefined'
    ? true
    : navigator.onLine !== false,
): string {
  if (!online) {
    return OFFLINE_FULL_TEXT_NOTICE;
  }
  if (
    error instanceof TypeError ||
    (error instanceof Error &&
      /^(?:failed to fetch|networkerror\b|load failed\b|fetch failed\b)/i.test(
        error.message.trim(),
      ))
  ) {
    return OFFLINE_FULL_TEXT_NOTICE;
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Could not load full article text.';
}
