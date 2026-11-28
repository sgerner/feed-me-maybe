export type OpenCardArticle = {
  id: string;
  url: string;
  read?: boolean | null;
  saved?: boolean | null;
  hidden?: boolean | null;
  thumbs_down?: boolean | null;
};

/**
 * Determines whether opening an article card in an active list should remove
 * the card (and advance pagination offsets when online) or keep it visible and
 * marked as read.
 */
export function resolveOpenCardTransition<T extends OpenCardArticle>(options: {
  article: T;
  hideOnOpen: boolean;
  savedOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
  unreadOnly?: boolean;
}): {
  shouldRemove: boolean;
  willAutoHide: boolean;
  nextArticle: T;
} {
  const {
    article,
    hideOnOpen,
    savedOnly = false,
    feedbackMode = 'standard',
    unreadOnly = false,
  } = options;

  const isBoostReview = feedbackMode === 'boost';
  const isSaved = Boolean(article.saved) || savedOnly;
  const isAlreadyHidden = Boolean(article.hidden);
  const willAutoHide =
    !isSaved && !isBoostReview && hideOnOpen && !isAlreadyHidden;
  const shouldRemove =
    !savedOnly && !isBoostReview && (unreadOnly || willAutoHide);

  const nextArticle: T = {
    ...article,
    read: true,
    ...(willAutoHide ? { hidden: true } : {}),
  };

  return {
    shouldRemove,
    willAutoHide,
    nextArticle,
  };
}

/**
 * Validates an external publisher URL for safe rendering in an anchor tag.
 * Only absolute `http:` and `https:` URLs without embedded credentials are allowed.
 */
export function safeExternalArticleUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}
