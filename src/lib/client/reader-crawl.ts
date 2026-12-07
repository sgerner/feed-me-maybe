import { stripHtmlToText } from '#lib/utils/format.ts';

export type ReaderCrawlStatus = 'idle' | 'pending' | 'failed';

export type ArticleUpdatedEventDetail = {
  articleId: string;
  feedId?: string | null;
  status: 'upgraded' | 'unchanged' | 'failed';
  upgraded?: boolean;
  bodyOrigin?: string | null;
  content?: string | null;
  imageUrl?: string | null;
  aiSummary?: string | null;
  error?: string | null;
  retryable?: boolean;
};

export const OFFLINE_FULL_TEXT_NOTICE =
  'You are offline. Reconnect to fetch full article text from the publisher.';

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
    ...(typeof candidate.bodyOrigin === 'string'
      ? { bodyOrigin: candidate.bodyOrigin }
      : {}),
    ...(typeof candidate.content === 'string'
      ? { content: candidate.content }
      : {}),
    ...(typeof candidate.imageUrl === 'string'
      ? { imageUrl: candidate.imageUrl }
      : {}),
    ...(typeof candidate.aiSummary === 'string'
      ? { aiSummary: candidate.aiSummary }
      : candidate.aiSummary === null
        ? { aiSummary: null }
        : {}),
    ...(typeof candidate.error === 'string' ? { error: candidate.error } : {}),
    ...(typeof candidate.retryable === 'boolean'
      ? { retryable: candidate.retryable }
      : {}),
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

/**
 * Decides whether an incoming `article_updated` crawl payload should replace
 * the currently rendered reader HTML.
 *
 * When `detail.upgraded === true` (including forced or custom CSS-selector
 * extractions that intentionally remove publisher chrome and therefore have
 * fewer characters than a noisy RSS body), the new HTML is accepted as long as
 * it has non-empty readable text or embedded media.
 */
export function applyUpgradedReaderContent(input: {
  currentArticleId: string;
  currentContent: string | null | undefined;
  summary: string | null | undefined;
  detail: ArticleUpdatedEventDetail | null | undefined;
}): {
  accepted: boolean;
  nextContent: string | null;
  nextImageUrl: string | null;
  nextCrawlStatus: ReaderCrawlStatus | null;
  errorMessage: string;
} {
  const { currentArticleId, currentContent, summary, detail } = input;
  if (!detail || detail.articleId !== currentArticleId) {
    return {
      accepted: false,
      nextContent: null,
      nextImageUrl: null,
      nextCrawlStatus: null,
      errorMessage: '',
    };
  }

  if (detail.status === 'failed') {
    return {
      accepted: false,
      nextContent: null,
      nextImageUrl: null,
      nextCrawlStatus: 'failed',
      errorMessage: typeof detail.error === 'string' ? detail.error.trim() : '',
    };
  }

  if (detail.status === 'unchanged') {
    return {
      accepted: false,
      nextContent: null,
      nextImageUrl: null,
      nextCrawlStatus: 'idle',
      errorMessage: '',
    };
  }

  const incoming = typeof detail.content === 'string' ? detail.content : '';
  const incomingText = stripHtmlToText(incoming);
  const hasRichMedia = /<(?:img|picture|video|audio|iframe|svg|pre)\b/i.test(
    incoming,
  );
  if (!incoming.trim() || (!incomingText && !hasRichMedia)) {
    return {
      accepted: false,
      nextContent: null,
      nextImageUrl: null,
      nextCrawlStatus: 'idle',
      errorMessage: '',
    };
  }

  if (detail.upgraded !== true) {
    const existingLen = Math.max(
      stripHtmlToText(currentContent).length,
      stripHtmlToText(summary).length,
    );
    if (existingLen > 0 && incomingText.length <= existingLen) {
      return {
        accepted: false,
        nextContent: null,
        nextImageUrl: null,
        nextCrawlStatus: 'idle',
        errorMessage: '',
      };
    }
  }

  return {
    accepted: true,
    nextContent: incoming,
    nextImageUrl:
      typeof detail.imageUrl === 'string' && detail.imageUrl.trim()
        ? detail.imageUrl.trim()
        : null,
    nextCrawlStatus: 'idle',
    errorMessage: '',
  };
}
