export type ArticleLinkFields = {
  url: string;
  external_url?: string | null;
  comments_url?: string | null;
};

function normalizeHttpUrl(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

export function isRedditCommentsPermalink(
  value: string | null | undefined,
): boolean {
  const normalized = normalizeHttpUrl(value);
  if (!normalized) return false;
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    return (
      (host === 'reddit.com' || host.endsWith('.reddit.com')) &&
      parsed.pathname.includes('/comments/')
    );
  } catch {
    return false;
  }
}

export function resolveArticlePublisherUrl(article: ArticleLinkFields): string {
  return normalizeHttpUrl(article.external_url) || article.url;
}

export function resolveArticleDiscussionUrl(
  article: ArticleLinkFields,
): string {
  const explicit = normalizeHttpUrl(article.comments_url);
  if (explicit) return explicit;
  if (isRedditCommentsPermalink(article.url)) {
    return article.url;
  }
  return '';
}

export function resolveRedditCommentsUrl(article: ArticleLinkFields): string {
  const discussion = resolveArticleDiscussionUrl(article);
  if (isRedditCommentsPermalink(discussion)) {
    return discussion;
  }
  if (isRedditCommentsPermalink(article.url)) {
    return article.url;
  }
  return '';
}
