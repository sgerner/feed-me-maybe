export type FeedPreviewFormat =
  'rss' | 'atom' | 'json' | 'hfeed' | 'reddit' | 'web_scrape';

export type FeedPreviewSampleItem = {
  title: string;
  url: string;
  publishedAt: number | null;
};

export type FeedPreviewCandidate = {
  url: string;
  redirectedFromUrl?: string;
  title: string;
  streamLabel?: string;
  description: string;
  siteUrl: string;
  blogrollUrl?: string;
  format: FeedPreviewFormat;
  type: FeedPreviewFormat;
  mimeType?: string;
  hasStreamTitle?: boolean;
  alreadySubscribed: boolean;
  feedId?: string;
  enabled?: boolean;
  pollSuspendedReason?: string | null;
  totalItems: number;
  matchedCount?: number;
  latestPostAt: number | null;
  recentPostCount30d: number;
  postsPerWeek: number;
  hasPublishDates: boolean;
  isDormant: boolean;
  sampleItems: FeedPreviewSampleItem[];
};

export type FeedPreviewResponse = {
  requestedUrl: string;
  sourceType: 'reddit' | 'rss' | 'web_scrape';
  blogrollUrl?: string;
  candidates: FeedPreviewCandidate[];
};

export type PodcastSearchResult = {
  title: string;
  author: string;
  genre: string;
  artworkUrl: string;
  feedUrl: string;
  alreadySubscribed: boolean;
  feedId?: string;
  enabled?: boolean;
  pollSuspendedReason?: string | null;
};

export type PodcastSearchResponse = {
  query: string;
  results: PodcastSearchResult[];
};

export function formatWeeklyPostRate(candidate: {
  totalItems: number;
  postsPerWeek: number;
  hasPublishDates: boolean;
}): string {
  if (candidate.totalItems > 0 && !candidate.hasPublishDates) {
    return 'Cadence unknown';
  }
  const rate = candidate.postsPerWeek;
  if (!Number.isFinite(rate) || rate <= 0) {
    return '0 posts/wk (30d)';
  }
  const formatted = Number.isInteger(rate) ? String(rate) : rate.toFixed(1);
  return `${formatted} ${rate === 1 ? 'post' : 'posts'}/wk (30d)`;
}

export function formatPreviewPostDate(
  timestampMs: number | null,
  nowMs = Date.now(),
): string {
  if (timestampMs == null || !Number.isFinite(timestampMs)) {
    return 'No date';
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return 'No date';

  const diffMs = Math.max(0, nowMs - timestampMs);
  const diffHours = Math.floor(diffMs / (60 * 60 * 1000));
  if (diffHours < 1) return 'Just now';
  if (diffHours < 24) return `${diffHours}h ago`;

  const diffDays = Math.floor(diffMs / (24 * 60 * 60 * 1000));
  if (diffDays < 7) return `${diffDays}d ago`;

  const sameYear = date.getUTCFullYear() === new Date(nowMs).getUTCFullYear();
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

export function formatDisplaySiteUrl(siteUrl: string): string {
  try {
    const parsed = new URL(siteUrl);
    const cleanHost = parsed.hostname.replace(/^www\./i, '');
    const cleanPath =
      parsed.pathname && parsed.pathname !== '/'
        ? parsed.pathname.replace(/\/+$/, '')
        : '';
    const combined = `${cleanHost}${cleanPath}`;
    return combined.length > 48 ? `${combined.slice(0, 45)}...` : combined;
  } catch {
    return siteUrl;
  }
}

export { extractClientUrlCredentials } from '#lib/redirect-banner.ts';
