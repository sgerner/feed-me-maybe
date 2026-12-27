import {
  deriveRedditThreadPermalink,
  isRedditUrl,
} from '#lib/reddit-comments.ts';
import { buildAuthorSearchQuery } from '#lib/search-query.ts';
import { extractSameDocumentFragment } from '#lib/utils/format.ts';
import { stripTrackingParamsFromUrl } from '#lib/utils/tracking-url.ts';

export type ArticleLinkRecord = {
  url: string;
  external_url?: string | null;
  comments_url?: string | null;
};

export type DiscoverableLinkedSiteArticle = ArticleLinkRecord & {
  feed_site_url?: string | null;
  feed_url?: string | null;
};

export type SubscribedFeedLinkRecord = {
  url?: string | null;
  site_url?: string | null;
};

export type DiscoverableLinkedSite = {
  url: string;
  host: string;
};

export interface ReaderSiblingCoverage {
  id: string;
  feed_id: string;
  feed_title: string;
  title: string;
  read: boolean;
  published_at: number | null;
  comments_url: string | null;
}

function safeHttpHref(value: string | null | undefined): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    return stripTrackingParamsFromUrl(parsed.href);
  } catch {
    return '';
  }
}

function normalizeComparableHost(value: string | null | undefined): string {
  const safe = safeHttpHref(value);
  if (!safe) return '';
  try {
    return new URL(safe).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function safeFeedSiteUrl(value: unknown): string {
  return typeof value === 'string' ? safeHttpHref(value) : '';
}

/**
 * Returns the validated, tracking-stripped HTTP(S) permalink for the feed item
 * itself (`article.url`), or `''` when absent or unsafe.
 */
export function resolveArticleFeedPermalink(
  article: Pick<ArticleLinkRecord, 'url'>,
): string {
  return safeHttpHref(article.url);
}

function normalizeComparableUrl(value: string): string {
  const safe = safeHttpHref(value);
  if (!safe) return '';
  try {
    const parsed = new URL(safe);
    parsed.hash = '';
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }
    return parsed.href;
  } catch {
    return safe;
  }
}

/**
 * Returns `true` only when `article.url` and `article.external_url` are both
 * valid HTTP(S) URLs that differ after normalization (such as link-blog posts
 * or link-aggregator items).
 */
export function isLinkBlogArticle(article: ArticleLinkRecord): boolean {
  const entryUrl = safeHttpHref(article.url);
  const externalUrl = safeHttpHref(article.external_url);
  if (!entryUrl || !externalUrl) return false;
  return (
    normalizeComparableUrl(entryUrl) !== normalizeComparableUrl(externalUrl)
  );
}

export function isRedditCommentsPermalink(
  value: string | null | undefined,
): boolean {
  const safe = safeHttpHref(value);
  if (!safe || !isRedditUrl(safe)) return false;
  return Boolean(deriveRedditThreadPermalink(safe));
}

/**
 * Resolves the outbound destination for "open original link" actions (`v`
 * shortcut, `tab` open mode, embedded iframe/proxy mode, and reader Original
 * action), preferring `external_url` on link-aggregator items (HN, Lobsters,
 * Reddit link posts, linkblogs) and falling back to `article.url`.
 */
export function resolveArticlePrimaryExternalUrl(
  article: ArticleLinkRecord,
): string {
  return safeHttpHref(article.external_url) || safeHttpHref(article.url);
}

export const resolveArticlePublisherUrl = resolveArticlePrimaryExternalUrl;

/**
 * Resolves a linked external site that can be fed into feed discovery from the
 * article reader, returning `{ url, host }` only when the linked host differs
 * from the article's own feed (`feed_site_url` / `feed_url`) and all subscribed
 * feeds. Preserves the full primary external URL so path-based feeds on shared
 * hosts still discover properly.
 */
export function resolveDiscoverableLinkedSite(
  article: DiscoverableLinkedSiteArticle,
  subscribedFeeds?: ReadonlyArray<SubscribedFeedLinkRecord>,
): DiscoverableLinkedSite | null {
  const url = resolveArticlePrimaryExternalUrl(article);
  if (!url) return null;

  const host = normalizeComparableHost(url);
  if (!host) return null;

  if (
    normalizeComparableHost(article.feed_site_url) === host ||
    normalizeComparableHost(article.feed_url) === host
  ) {
    return null;
  }

  if (subscribedFeeds) {
    for (const feed of subscribedFeeds) {
      if (
        normalizeComparableHost(feed.site_url) === host ||
        normalizeComparableHost(feed.url) === host
      ) {
        return null;
      }
    }
  }

  return { url, host };
}

/**
 * Resolves a distinct discussion thread URL when present (`comments_url`,
 * `article.url` on link-aggregator items that also carry a distinct
 * `external_url`, or a Reddit `/comments/` thread URL), returning `''` when
 * no separate discussion link exists.
 */
export function resolveArticleDiscussionUrl(
  article: ArticleLinkRecord,
): string {
  const explicitComments = safeHttpHref(article.comments_url);
  const entryUrl = safeHttpHref(article.url);
  const externalUrl = safeHttpHref(article.external_url);

  if (explicitComments) {
    const resolvedExplicit =
      deriveRedditThreadPermalink(explicitComments) || explicitComments;
    if (
      externalUrl &&
      normalizeComparableUrl(resolvedExplicit) ===
        normalizeComparableUrl(externalUrl)
    ) {
      return '';
    }
    return resolvedExplicit;
  }

  if (
    externalUrl &&
    entryUrl &&
    normalizeComparableUrl(externalUrl) !== normalizeComparableUrl(entryUrl)
  ) {
    return deriveRedditThreadPermalink(entryUrl) || entryUrl;
  }

  const derivedThread = deriveRedditThreadPermalink(entryUrl);
  if (derivedThread) {
    return derivedThread;
  }

  return '';
}

/**
 * Resolves the canonical Reddit `/comments/` thread URL for inline comment
 * loading in the reader, checking `comments_url` first and `url` second.
 */
export function resolveRedditThreadPermalink(
  article: ArticleLinkRecord,
): string {
  for (const candidate of [article.comments_url, article.url]) {
    const safe = safeHttpHref(candidate);
    if (!safe) continue;
    const threadUrl = deriveRedditThreadPermalink(safe);
    if (threadUrl) {
      return threadUrl;
    }
  }
  return '';
}

export const resolveRedditCommentsUrl = resolveRedditThreadPermalink;

/**
 * Builds a `/search?q=author:"..."` href for an article author, trimming
 * whitespace, escaping double quotes for the search query parser, and
 * returning `null` when the author is empty or contains no searchable word
 * characters.
 */
export function buildAuthorSearchHref(
  author: string | null | undefined,
): string | null {
  const query = buildAuthorSearchQuery(author);
  if (!query) return null;
  return `/search?q=${encodeURIComponent(query)}`;
}

/**
 * Returns the extra pixel height (`48px` for one `.article-menu-item` plus
 * `gap-1`) needed by the fallback card overflow menu height estimate before a
 * closed `<details>` menu has laid out its DOM children.
 */
export function resolveOverflowMenuDiscussionHeightAllowance(
  article: ArticleLinkRecord,
): number {
  return resolveArticleDiscussionUrl(article) ? 48 : 0;
}

export interface ExtractedArticleLink {
  url: string;
  normalizedUrl: string;
  label: string;
  host: string;
}

export interface ExtractArticleLinkCandidate {
  href: string | null | undefined;
  text?: string | null | undefined;
}

export interface ExtractArticleLinksOptions {
  articleUrl?: string | null;
  alternateSameDocUrl?: string | null;
}

function cleanLinkAnchorText(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function formatFallbackLinkLabel(parsed: URL, displayHost: string): string {
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  if (!trimmedPath) {
    return displayHost;
  }
  return `${displayHost}${trimmedPath}`;
}

function resolveCandidateHttpHref(
  rawHref: string,
  articleUrl?: string | null,
): string {
  const direct = safeHttpHref(rawHref);
  if (direct) return direct;

  if (!articleUrl?.trim()) return '';
  if (/^\s*[a-z][a-z0-9+.-]*:/i.test(rawHref)) {
    return '';
  }

  try {
    const base = new URL(articleUrl.trim());
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      return '';
    }
    const resolved = new URL(rawHref.trim(), base);
    return safeHttpHref(resolved.href);
  } catch {
    return '';
  }
}

/**
 * Extracts unique, tracking-stripped HTTP(S) outbound links from candidate
 * `{ href, text }` pairs while rejecting non-HTTP(S) schemes, URLs with
 * embedded credentials, and same-page fragment anchors. Deduplicates by
 * normalized URL while preserving first-seen order.
 */
export function extractArticleLinksFromCandidates(
  candidates: Iterable<ExtractArticleLinkCandidate>,
  options: ExtractArticleLinksOptions = {},
): ExtractedArticleLink[] {
  const results: ExtractedArticleLink[] = [];
  const indexByNormalizedUrl = new Map<string, number>();
  const hasExplicitLabelByNormalizedUrl = new Map<string, boolean>();

  for (const candidate of candidates) {
    const rawHref =
      typeof candidate.href === 'string' ? candidate.href.trim() : '';
    if (!rawHref) continue;

    if (
      extractSameDocumentFragment(
        rawHref,
        options.articleUrl,
        options.alternateSameDocUrl,
      ) !== null
    ) {
      continue;
    }

    const safeUrl = resolveCandidateHttpHref(rawHref, options.articleUrl);
    if (!safeUrl) continue;

    const normalizedUrl = normalizeComparableUrl(safeUrl);
    if (!normalizedUrl) continue;

    let parsed: URL;
    try {
      parsed = new URL(safeUrl);
    } catch {
      continue;
    }

    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host) continue;

    const cleanedText = cleanLinkAnchorText(candidate.text);
    const existingIndex = indexByNormalizedUrl.get(normalizedUrl);
    if (existingIndex !== undefined) {
      if (cleanedText && !hasExplicitLabelByNormalizedUrl.get(normalizedUrl)) {
        results[existingIndex] = {
          ...results[existingIndex],
          label: cleanedText,
        };
        hasExplicitLabelByNormalizedUrl.set(normalizedUrl, true);
      }
      continue;
    }

    const label = cleanedText || formatFallbackLinkLabel(parsed, host);
    indexByNormalizedUrl.set(normalizedUrl, results.length);
    hasExplicitLabelByNormalizedUrl.set(normalizedUrl, Boolean(cleanedText));
    results.push({
      url: safeUrl,
      normalizedUrl,
      label,
      host,
    });
  }

  return results;
}

/**
 * Read-only DOM extraction of unique external HTTP(S) links from a rendered
 * article container (such as `articleContentEl`).
 */
export function extractArticleLinks(
  container: ParentNode | null | undefined,
  options: ExtractArticleLinksOptions = {},
): ExtractedArticleLink[] {
  if (!container) return [];
  const anchors = container.querySelectorAll('a[href]');
  const candidates: ExtractArticleLinkCandidate[] = [];
  for (const anchor of anchors) {
    if (
      anchor.hasAttribute('data-timestamp') ||
      anchor.closest('[data-tts-ignore]')
    ) {
      continue;
    }
    candidates.push({
      href: anchor.getAttribute('href'),
      text: anchor.textContent,
    });
  }
  return extractArticleLinksFromCandidates(candidates, options);
}
