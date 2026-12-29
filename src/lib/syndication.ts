export type ReadTokenScope = 'feeds' | 'api';

export type SyndicationFormat = 'rss' | 'atom' | 'json';

export type SyndicationStreamKind =
  'saved' | 'tag' | 'category' | 'search' | 'briefing';

export const SESSION_FEED_TOKEN_STORAGE_KEY =
  'feed-me-maybe:session-feed-token';

export function isValidFeedTokenSecret(
  value: string | null | undefined,
): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^fmm_\S+$/.test(trimmed);
}

export type SyndicationUrlOptions = {
  stream: SyndicationStreamKind;
  format?: SyndicationFormat;
  token?: string | null;
  tag?: string | null;
  category?: string | null;
  searchId?: string | null;
  query?: string | null;
  sort?: string | null;
  unread?: boolean | null;
  days?: number | null;
  feedId?: string | null;
};

export const SYNDICATION_FORMAT_LABELS: Readonly<
  Record<SyndicationFormat, string>
> = {
  rss: 'RSS 2.0',
  atom: 'Atom 1.0',
  json: 'JSON Feed 1.1',
};

export const SYNDICATION_MIME_TYPES: Readonly<
  Record<SyndicationFormat, string>
> = {
  rss: 'application/rss+xml; charset=utf-8',
  atom: 'application/atom+xml; charset=utf-8',
  json: 'application/feed+json; charset=utf-8',
};

export function normalizeSyndicationFormat(
  raw: string | null | undefined,
): SyndicationFormat | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'rss' || normalized === 'xml' || normalized === 'rss2') {
    return 'rss';
  }
  if (normalized === 'atom') {
    return 'atom';
  }
  if (normalized === 'json' || normalized === 'jsonfeed') {
    return 'json';
  }
  return null;
}

function buildSyndicationPath(options: SyndicationUrlOptions): string {
  const format: SyndicationFormat = options.format ?? 'rss';
  const params = new URLSearchParams();

  let basePath: string;
  switch (options.stream) {
    case 'saved': {
      basePath = `/syndication/saved.${format}`;
      if (options.feedId?.trim()) {
        params.set('feedId', options.feedId.trim());
      }
      if (options.tag?.trim()) {
        params.set('tag', options.tag.trim());
      }
      if (options.unread) {
        params.set('unread', '1');
      }
      if (options.sort?.trim() && options.sort.trim() !== 'newest') {
        params.set('sort', options.sort.trim());
      }
      break;
    }
    case 'tag': {
      const tag = options.tag?.trim();
      if (tag && !/[\\/]/.test(tag)) {
        basePath = `/syndication/tag/${encodeURIComponent(tag)}.${format}`;
      } else {
        basePath = `/syndication/tag.${format}`;
        if (tag) {
          params.set('tag', tag);
        }
      }
      if (options.unread) {
        params.set('unread', '1');
      }
      if (options.sort?.trim() && options.sort.trim() !== 'newest') {
        params.set('sort', options.sort.trim());
      }
      break;
    }
    case 'category': {
      basePath = `/syndication/category.${format}`;
      if (options.category?.trim()) {
        params.set('category', options.category.trim());
      }
      if (options.unread) {
        params.set('unread', '1');
      }
      if (options.sort?.trim()) {
        params.set('sort', options.sort.trim());
      }
      break;
    }
    case 'search': {
      const searchId = options.searchId?.trim();
      if (searchId) {
        basePath = `/syndication/search/${encodeURIComponent(searchId)}.${format}`;
      } else {
        basePath = `/syndication/search.${format}`;
        if (options.query?.trim()) {
          params.set('q', options.query.trim());
        }
        if (options.sort?.trim()) {
          params.set('sort', options.sort.trim());
        }
      }
      break;
    }
    case 'briefing': {
      basePath = `/syndication/briefing.${format}`;
      if (
        typeof options.days === 'number' &&
        Number.isInteger(options.days) &&
        options.days !== 7
      ) {
        params.set('days', String(options.days));
      }
      if (options.category?.trim()) {
        params.set('category', options.category.trim());
      } else if (options.feedId?.trim()) {
        params.set('feedId', options.feedId.trim());
      }
      break;
    }
  }

  if (options.token?.trim()) {
    params.set('token', options.token.trim());
  }

  const queryString = params.toString();
  return queryString ? `${basePath}?${queryString}` : basePath;
}

export function buildSyndicationUrl(
  origin: string,
  options: SyndicationUrlOptions,
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}${buildSyndicationPath(options)}`;
}

export function buildTokensSettingsHref(options: {
  stream?: SyndicationStreamKind;
  format?: SyndicationFormat;
  tag?: string | null;
  category?: string | null;
  searchId?: string | null;
  query?: string | null;
  sort?: string | null;
  unread?: boolean | null;
  days?: number | null;
  feedId?: string | null;
}): string {
  const params = new URLSearchParams();
  if (options.stream) params.set('stream', options.stream);
  if (options.format) params.set('format', options.format);
  if (options.tag?.trim()) params.set('tag', options.tag.trim());
  if (options.category?.trim()) params.set('category', options.category.trim());
  if (options.searchId?.trim()) params.set('searchId', options.searchId.trim());
  if (options.query?.trim()) params.set('q', options.query.trim());
  if (options.unread) params.set('unread', '1');
  if (options.sort?.trim()) params.set('sort', options.sort.trim());
  if (typeof options.days === 'number' && Number.isInteger(options.days)) {
    params.set('days', String(options.days));
  }
  if (options.feedId?.trim()) params.set('feedId', options.feedId.trim());
  const qs = params.toString();
  return qs ? `/settings/tokens?${qs}` : '/settings/tokens';
}
