import { DOMParser } from 'linkedom';
import {
  applyCustomHeadersToRecord,
  isSameHttpOrigin,
} from '#lib/server/feed-auth.ts';
import {
  fetchFeed,
  type DiscoveredFeedLinkResult,
  type FeedFormat,
  type FetchResult,
} from '#lib/server/feed/fetcher.ts';
import {
  MAX_FEED_RESPONSE_BYTES,
  MAX_JSON_RESPONSE_BYTES,
  SafeFetchError,
  fetchSafe,
  readResponseText,
  validatePublicUrl,
} from '#lib/server/network.ts';
import { coerceText } from '#lib/server/normalization.ts';
import {
  isPublicBlueskyDomain,
  normalizeBlueskyDid,
  normalizeFeedSourceUrl,
} from '#lib/server/source-url.ts';

const MAX_CONCURRENT_PLATFORM_PROBES = 4;
const PLATFORM_ATTEMPT_TIMEOUT_MS = 15_000;

const GITHUB_RESERVED_SEGMENTS = new Set([
  'about',
  'account',
  'apps',
  'blog',
  'codespaces',
  'collections',
  'contact',
  'customer-stories',
  'dashboard',
  'enterprise',
  'events',
  'explore',
  'features',
  'gist',
  'gists',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'organizations',
  'packages',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'session',
  'settings',
  'signup',
  'site',
  'sponsors',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
]);

const MEDIUM_RESERVED_SEGMENTS = new Set([
  'about',
  'account',
  'creators',
  'explore',
  'feed',
  'following',
  'for-you',
  'get-started',
  'help',
  'jobs',
  'lists',
  'login',
  'm',
  'me',
  'membership',
  'new-story',
  'notifications',
  'p',
  'plans',
  'policy',
  'privacy',
  'search',
  'settings',
  'signin',
  'signup',
  'sitemap',
  'stories',
  'tag',
  'tags',
  'terms',
  'topic',
  'topics',
  'verified-authors',
  'write',
]);

const GITLAB_RESERVED_SEGMENTS = new Set([
  'about',
  'admin',
  'api',
  'assets',
  'dashboard',
  'explore',
  'groups',
  'help',
  'import',
  'invites',
  'jwt',
  'login',
  'logout',
  'oauth',
  'profile',
  'projects',
  'public',
  'register',
  'robots.txt',
  'search',
  'sign_in',
  'sign_up',
  'sitemap.xml',
  'snippets',
  'uploads',
  'users',
]);

const CODEBERG_RESERVED_SEGMENTS = new Set([
  'about',
  'admin',
  'api',
  'assets',
  'attachments',
  'avatars',
  'explore',
  'help',
  'issues',
  'login',
  'logout',
  'milestones',
  'notifications',
  'org',
  'orgs',
  'pulls',
  'repo',
  'repos',
  'robots.txt',
  'search',
  'settings',
  'signin',
  'signup',
  'sitemap.xml',
  'swagger',
  'user',
  'users',
]);

const NON_MASTODON_HANDLE_HOSTS = new Set([
  'arxiv.org',
  'bsky.app',
  'codeberg.org',
  'github.com',
  'gitlab.com',
  'hnrss.org',
  'lobste.rs',
  'medium.com',
  'news.ycombinator.com',
  'npmjs.com',
  'podcasts.apple.com',
  'reddit.com',
  'substack.com',
  'threads.net',
  'tiktok.com',
  'unsplash.com',
  'youtube.com',
  'youtu.be',
]);

const NON_LEMMY_HOSTS = new Set([
  'arxiv.org',
  'bsky.app',
  'codeberg.org',
  'github.com',
  'gitlab.com',
  'hnrss.org',
  'lobste.rs',
  'medium.com',
  'news.ycombinator.com',
  'npmjs.com',
  'podcasts.apple.com',
  'reddit.com',
  'substack.com',
  'threads.net',
  'tiktok.com',
  'unsplash.com',
  'youtube.com',
  'youtu.be',
]);

const GENERIC_YOUTUBE_FEED_TITLES = new Set([
  'videos',
  'short videos',
  'shorts',
  'live streams',
  'uploads',
  'youtube',
]);

type SynthesizedSpec = {
  url: string;
  streamLabel: string;
  linkTitle?: string;
  mimeType: string;
  formatHint: FeedFormat;
};

export type PlatformDiscoveryResult =
  | {
      handled: true;
      ok: true;
      useProxy: boolean;
      autoEnabledProxy: boolean;
      discoveredFeeds: DiscoveredFeedLinkResult[];
      primaryFetchResult: FetchResult;
    }
  | {
      handled: true;
      ok: false;
      useProxy: boolean;
      error: string;
      fetchResult: FetchResult;
    }
  | {
      handled: false;
    };

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      }
    }),
  );
  return results;
}

function isNonMastodonHandleHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (NON_MASTODON_HANDLE_HOSTS.has(lower)) return true;
  for (const domain of NON_MASTODON_HANDLE_HOSTS) {
    if (lower.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function isNonLemmyHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (NON_LEMMY_HOSTS.has(lower)) return true;
  for (const domain of NON_LEMMY_HOSTS) {
    if (lower.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function isYoutubeHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'youtube.com' ||
    lower.endsWith('.youtube.com') ||
    lower === 'youtu.be'
  );
}

function isGithubHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'github.com' || lower === 'www.github.com';
}

function isMediumHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'medium.com' || lower.endsWith('.medium.com');
}

function isMediumSubdomainHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (!lower.endsWith('.medium.com') || lower === 'www.medium.com') {
    return false;
  }
  const subdomain = lower.slice(0, -'.medium.com'.length);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(subdomain);
}

function isGitlabHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'gitlab.com' || lower === 'www.gitlab.com';
}

function isCodebergHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'codeberg.org' || lower === 'www.codeberg.org';
}

function isBlueskyHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'bsky.app' || lower === 'www.bsky.app';
}

function isSubstackSubdomainHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    !lower.endsWith('.substack.com') ||
    lower === 'www.substack.com' ||
    lower === 'open.substack.com'
  ) {
    return false;
  }
  const subdomain = lower.slice(0, -'.substack.com'.length);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(subdomain);
}

function isApplePodcastsHost(hostname: string): boolean {
  return hostname.toLowerCase() === 'podcasts.apple.com';
}

function isArxivHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'arxiv.org' ||
    lower === 'www.arxiv.org' ||
    lower === 'export.arxiv.org'
  );
}

function isArxivRssHost(hostname: string): boolean {
  return hostname.toLowerCase() === 'rss.arxiv.org';
}

function isLobstersHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'lobste.rs' || lower === 'www.lobste.rs';
}

function isHackerNewsHost(hostname: string): boolean {
  return hostname.toLowerCase() === 'news.ycombinator.com';
}

function isHnrssHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'hnrss.org' || lower === 'www.hnrss.org';
}

function extractArxivCategorySlug(segment: string): string | null {
  const decoded = safeDecodePathSegment(segment);
  if (!decoded) return null;
  const parts = decoded.split('+');
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)?$/i.test(part)) {
      return null;
    }
  }
  return parts.join('+');
}

function extractLobstersTagSlug(segment: string): string | null {
  const decoded = safeDecodePathSegment(segment);
  if (!decoded) return null;
  const parts = decoded.split(',');
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (!/^[a-z0-9][a-z0-9_+-]*$/i.test(part)) {
      return null;
    }
  }
  return parts.join(',');
}

function extractLobstersDomainSlug(segment: string): string | null {
  const decoded = safeDecodePathSegment(segment);
  if (!decoded) return null;
  const lower = decoded.toLowerCase();
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      lower,
    )
  ) {
    return null;
  }
  return lower;
}

function extractLobstersUserSlug(segment: string): string | null {
  const decoded = safeDecodePathSegment(segment);
  if (!decoded || !/^[a-z0-9][a-z0-9_-]*$/i.test(decoded)) {
    return null;
  }
  return decoded;
}

function extractLobstersTildeUserSlug(segment: string): string | null {
  const decoded = safeDecodePathSegment(segment);
  if (!decoded || !decoded.startsWith('~')) return null;
  const user = decoded.slice(1);
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(user)) {
    return null;
  }
  return user;
}

function extractLemmyActorSlug(segment: string): string | null {
  const decoded = safeDecodePathSegment(segment);
  if (!decoded) return null;
  const parts = decoded.split('@');
  if (parts.length > 2) return null;
  const [localName, rawDomain] = parts;
  if (
    localName === '.' ||
    localName === '..' ||
    !/^[a-z0-9_][a-z0-9_.-]*$/i.test(localName)
  ) {
    return null;
  }
  if (rawDomain === undefined) {
    return localName;
  }
  const domain = rawDomain.toLowerCase();
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      domain,
    )
  ) {
    return null;
  }
  return `${localName}@${domain}`;
}

function safeDecodePathSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment).trim();
    return decoded.length > 0 && !decoded.includes('/') ? decoded : null;
  } catch {
    return null;
  }
}

function extractBlueskyActor(segment: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }

  const normalizedDid = normalizeBlueskyDid(decoded);
  if (normalizedDid) {
    return normalizedDid;
  }

  const lower = decoded.toLowerCase();
  if (isPublicBlueskyDomain(lower)) {
    return lower;
  }

  return null;
}

export function inferStreamLabelFromFeedUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }

  if (isGithubHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 1 &&
      segments[0].toLowerCase().endsWith('.atom') &&
      segments[0].length > 5
    ) {
      return 'User activity';
    }
    if (segments.length >= 3) {
      const leaf = segments.at(-1)?.toLowerCase() ?? '';
      if (leaf === 'releases.atom') return 'Releases';
      if (leaf === 'tags.atom') return 'Tags';
      if (
        leaf === 'commits.atom' ||
        (segments[2]?.toLowerCase() === 'commits' && leaf.endsWith('.atom'))
      ) {
        return 'Commits';
      }
    }
    return undefined;
  }

  if (isGitlabHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 1 &&
      segments[0].toLowerCase().endsWith('.atom') &&
      segments[0].length > 5 &&
      !GITLAB_RESERVED_SEGMENTS.has(segments[0].slice(0, -5).toLowerCase())
    ) {
      return 'User activity';
    }
    const dashIndex = segments.indexOf('-');
    if (
      dashIndex >= 2 &&
      !GITLAB_RESERVED_SEGMENTS.has(segments[0].toLowerCase())
    ) {
      const afterDash = segments.slice(dashIndex + 1);
      const format = parsed.searchParams.get('format')?.toLowerCase();
      if (
        afterDash.length === 1 &&
        afterDash[0].toLowerCase() === 'releases.atom'
      ) {
        return 'Releases';
      }
      if (
        afterDash.length >= 2 &&
        afterDash[0].toLowerCase() === 'commits' &&
        format === 'atom'
      ) {
        return 'Commits';
      }
      if (
        afterDash.length === 1 &&
        afterDash[0].toLowerCase() === 'tags' &&
        format === 'atom'
      ) {
        return 'Tags';
      }
    }
    return undefined;
  }

  if (isCodebergHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 1 &&
      segments[0].toLowerCase().endsWith('.atom') &&
      segments[0].length > 5 &&
      !CODEBERG_RESERVED_SEGMENTS.has(segments[0].slice(0, -5).toLowerCase())
    ) {
      return 'User activity';
    }
    if (
      segments.length === 3 &&
      !CODEBERG_RESERVED_SEGMENTS.has(segments[0].toLowerCase())
    ) {
      const leaf = segments[2].toLowerCase();
      if (leaf === 'releases.rss' || leaf === 'releases.atom') {
        return 'Releases';
      }
      if (leaf === 'tags.rss' || leaf === 'tags.atom') {
        return 'Tags';
      }
    }
    return undefined;
  }

  if (isMediumHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (isMediumSubdomainHost(parsed.hostname)) {
      if (segments.length === 1 && segments[0].toLowerCase() === 'feed') {
        return 'Profile';
      }
      return undefined;
    }
    if (segments[0]?.toLowerCase() !== 'feed' || segments.length < 2) {
      return undefined;
    }
    if (
      segments.length === 2 &&
      segments[1].startsWith('@') &&
      segments[1].length > 1
    ) {
      return 'Profile';
    }
    if (
      segments.length === 3 &&
      segments[1].toLowerCase() === 'tag' &&
      segments[2].length > 0
    ) {
      return 'Tag';
    }
    if (
      segments.length === 4 &&
      segments[2].toLowerCase() === 'tagged' &&
      !MEDIUM_RESERVED_SEGMENTS.has(segments[1].toLowerCase()) &&
      segments[3].length > 0
    ) {
      return 'Publication tag';
    }
    if (
      segments.length === 2 &&
      !MEDIUM_RESERVED_SEGMENTS.has(segments[1].toLowerCase())
    ) {
      return 'Publication';
    }
    return undefined;
  }

  if (
    isYoutubeHost(parsed.hostname) &&
    parsed.pathname === '/feeds/videos.xml'
  ) {
    const playlistId = parsed.searchParams.get('playlist_id')?.trim() || '';
    const channelId = parsed.searchParams.get('channel_id')?.trim() || '';
    if (playlistId.startsWith('UULF')) return 'Videos (no Shorts)';
    if (playlistId.startsWith('UUSH')) return 'Shorts';
    if (playlistId.startsWith('UULV')) return 'Live streams';
    if (channelId.startsWith('UC') || playlistId.startsWith('UU')) {
      return 'All uploads';
    }
    if (playlistId) return 'Playlist';
    return undefined;
  }

  if (isBlueskyHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 3 &&
      segments[0].toLowerCase() === 'profile' &&
      extractBlueskyActor(segments[1]) !== null &&
      segments[2].toLowerCase() === 'rss'
    ) {
      return 'Profile';
    }
    return undefined;
  }

  if (isSubstackSubdomainHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 1 && segments[0].toLowerCase() === 'feed') {
      return 'Publication';
    }
    return undefined;
  }

  if (isArxivRssHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 2 &&
      extractArxivCategorySlug(segments[1]) !== null
    ) {
      const format = segments[0].toLowerCase();
      if (format === 'rss') return 'RSS 2.0';
      if (format === 'atom') return 'Atom';
    }
    return undefined;
  }

  if (isArxivHost(parsed.hostname)) {
    return undefined;
  }

  if (isLobstersHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 1) {
      const first = segments[0].toLowerCase();
      if (first === 'rss') return 'Front page';
      if (first === 'newest.rss') return 'Newest';
    }
    if (segments.length === 2 && segments[1].toLowerCase().endsWith('.rss')) {
      const prefix = segments[0].toLowerCase();
      const rawSlug = segments[1].slice(0, -4);
      if (prefix === 't' && extractLobstersTagSlug(rawSlug) !== null) {
        return 'Tag';
      }
      if (prefix === 'domains' && extractLobstersDomainSlug(rawSlug) !== null) {
        return 'Domain';
      }
      if (extractLobstersTildeUserSlug(segments[0]) !== null) {
        const leaf = segments[1].toLowerCase();
        if (leaf === 'stories.rss') return 'User stories';
        if (leaf === 'comments.rss') return 'User comments';
      }
    }
    return undefined;
  }

  if (isHackerNewsHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 1 && segments[0].toLowerCase() === 'rss') {
      return 'Front page';
    }
    return undefined;
  }

  if (isHnrssHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 1) {
      const view = segments[0].toLowerCase();
      if (view === 'newest') return 'Newest';
      if (view === 'ask') return 'Ask HN';
      if (view === 'show') return 'Show HN';
      if (view === 'frontpage') return 'Front page';
    }
    return undefined;
  }

  if (!isNonLemmyHost(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 3 &&
      segments[0].toLowerCase() === 'feeds' &&
      segments[2].toLowerCase().endsWith('.xml')
    ) {
      const kind = segments[1].toLowerCase();
      const rawActor = segments[2].slice(0, -4);
      if (extractLemmyActorSlug(rawActor) !== null) {
        if (kind === 'c') return 'Community';
        if (kind === 'u') return 'User';
      }
    }
  }

  if (!isNonMastodonHandleHost(parsed.hostname)) {
    if (
      /^\/(?:@[a-z0-9_.-]+|users\/[a-z0-9_.-]+)\.rss$/i.test(parsed.pathname)
    ) {
      return 'Profile';
    }
    if (/^\/tags\/[^/?#]+\.rss$/i.test(parsed.pathname)) {
      return 'Hashtag';
    }
  }

  return undefined;
}

async function probeSynthesizedSpecs(input: {
  specs: readonly SynthesizedSpec[];
  initialRequestUrl: string;
  overallDeadline: AbortSignal;
  requestedUseProxy: boolean;
  canFallbackToProxy: boolean;
  effectiveProxyBaseUrl?: string;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
}): Promise<DiscoveredFeedLinkResult[]> {
  const {
    specs,
    initialRequestUrl,
    overallDeadline,
    requestedUseProxy,
    canFallbackToProxy,
    effectiveProxyBaseUrl,
    authorization,
    cookie,
    userAgent,
    customHeaders,
  } = input;

  const validatedSpecs: SynthesizedSpec[] = [];
  const seenNormalized = new Set<string>();
  for (const spec of specs) {
    let validHref: string;
    try {
      validHref = validatePublicUrl(spec.url).href;
    } catch {
      continue;
    }
    const normalized = normalizeFeedSourceUrl(validHref);
    if (seenNormalized.has(normalized)) continue;
    seenNormalized.add(normalized);
    validatedSpecs.push({ ...spec, url: validHref });
  }

  if (validatedSpecs.length === 0) return [];

  const hasSensitiveHeaders = Boolean(
    authorization ||
    cookie ||
    (customHeaders && Object.keys(customHeaders).length > 0),
  );
  const settled = await mapWithConcurrency(
    validatedSpecs,
    MAX_CONCURRENT_PLATFORM_PROBES,
    async (spec): Promise<DiscoveredFeedLinkResult | null> => {
      if (overallDeadline.aborted) return null;
      const forwardSensitive =
        hasSensitiveHeaders && isSameHttpOrigin(spec.url, initialRequestUrl);
      const initialUseProxy = Boolean(
        !hasSensitiveHeaders && requestedUseProxy && effectiveProxyBaseUrl,
      );
      let candidateUseProxy = initialUseProxy;
      let candidateAutoEnabledProxy = false;

      const attemptDeadline = AbortSignal.any([
        overallDeadline,
        AbortSignal.timeout(PLATFORM_ATTEMPT_TIMEOUT_MS),
      ]);

      let result = await fetchFeed(spec.url, {
        adoptSelfLink: false,
        deadline: attemptDeadline,
        proxyBaseUrl: initialUseProxy ? effectiveProxyBaseUrl : undefined,
        ...(userAgent ? { userAgent } : {}),
        ...(forwardSensitive && authorization ? { authorization } : {}),
        ...(forwardSensitive && cookie ? { cookie } : {}),
        ...(forwardSensitive &&
        customHeaders &&
        Object.keys(customHeaders).length > 0
          ? { customHeaders }
          : {}),
      });

      if (
        (!result.success || !result.subscriptionUrl) &&
        !initialUseProxy &&
        !hasSensitiveHeaders &&
        canFallbackToProxy &&
        effectiveProxyBaseUrl &&
        !overallDeadline.aborted &&
        result.errorCode !== 'invalid_url' &&
        result.errorCode !== 'private_network'
      ) {
        const proxyDeadline = AbortSignal.any([
          overallDeadline,
          AbortSignal.timeout(PLATFORM_ATTEMPT_TIMEOUT_MS),
        ]);
        const proxied = await fetchFeed(spec.url, {
          adoptSelfLink: false,
          deadline: proxyDeadline,
          proxyBaseUrl: effectiveProxyBaseUrl,
          ...(userAgent ? { userAgent } : {}),
        });
        if (proxied.success && proxied.subscriptionUrl) {
          result = proxied;
          candidateUseProxy = true;
          candidateAutoEnabledProxy = true;
        }
      }

      if (!result.success || !result.subscriptionUrl) {
        return null;
      }

      const normalizedCandidateHref = normalizeFeedSourceUrl(spec.url);
      const normalizedSubscriptionHref = normalizeFeedSourceUrl(
        result.subscriptionUrl,
      );
      const redirectedFromUrl =
        result.permanentRedirect === true &&
        normalizedSubscriptionHref !== normalizedCandidateHref
          ? normalizedCandidateHref
          : undefined;

      return {
        url: result.subscriptionUrl,
        ...(redirectedFromUrl ? { redirectedFromUrl } : {}),
        linkTitle: spec.linkTitle,
        streamLabel: spec.streamLabel,
        mimeType: spec.mimeType,
        format: result.format ?? spec.formatHint,
        useProxy: candidateUseProxy,
        autoEnabledProxy: candidateAutoEnabledProxy,
        fetchResult: result,
        usedSensitiveAuthHeaders: Boolean(
          forwardSensitive &&
          isSameHttpOrigin(result.subscriptionUrl, initialRequestUrl),
        ),
      };
    },
  );

  const seenResolved = new Set<string>();
  return settled.filter((entry): entry is DiscoveredFeedLinkResult => {
    if (!entry) return false;
    const normalized = normalizeFeedSourceUrl(entry.url);
    if (seenResolved.has(normalized)) return false;
    seenResolved.add(normalized);
    return true;
  });
}

function extractYoutubeChannelMetadataFromHtml(html: string): {
  channelId: string | null;
  channelTitle: string;
} {
  let channelId: string | null = null;
  let channelTitle = '';

  try {
    const doc = new DOMParser().parseFromString(
      html,
      'text/html',
    ) as unknown as Document;

    for (const link of doc.querySelectorAll('link')) {
      const rel = (link.getAttribute('rel') || '').toLowerCase();
      const href = link.getAttribute('href') || '';
      if (!href) continue;

      if (rel === 'canonical') {
        const canonicalMatch =
          /\/channel\/(UC[A-Za-z0-9_-]{20,30})(?:[/?#]|$)/.exec(href);
        if (canonicalMatch) {
          channelId = canonicalMatch[1];
          break;
        }
      }

      if (rel.split(/\s+/).includes('alternate')) {
        const rssMatch =
          /[?&]channel_id=(UC[A-Za-z0-9_-]{20,30})(?:[&#]|$)/.exec(href);
        if (rssMatch) {
          channelId = rssMatch[1];
          break;
        }
      }
    }

    if (!channelId) {
      for (const meta of doc.querySelectorAll('meta')) {
        const itemprop = (meta.getAttribute('itemprop') || '').toLowerCase();
        const property = (meta.getAttribute('property') || '').toLowerCase();
        const content = (meta.getAttribute('content') || '').trim();
        if (!content) continue;
        if (
          (itemprop === 'channelid' || itemprop === 'identifier') &&
          /^UC[A-Za-z0-9_-]{20,30}$/.test(content)
        ) {
          channelId = content;
          break;
        }
        if (property === 'og:url') {
          const ogMatch = /\/channel\/(UC[A-Za-z0-9_-]{20,30})(?:[/?#]|$)/.exec(
            content,
          );
          if (ogMatch) {
            channelId = ogMatch[1];
            break;
          }
        }
      }
    }

    const ogTitle = doc
      .querySelector('meta[property="og:title"]')
      ?.getAttribute('content')
      ?.trim();
    const rawDocTitle = doc.querySelector('title')?.textContent?.trim();
    const cleanedDocTitle = rawDocTitle
      ? rawDocTitle.replace(/\s*-\s*YouTube\s*$/i, '').trim()
      : '';
    channelTitle = coerceText(ogTitle || cleanedDocTitle);
  } catch {
    // Fall through to regex extraction below
  }

  if (!channelId) {
    const regexPatterns = [
      /\/channel\/(UC[A-Za-z0-9_-]{20,30})(?:["'/?#]|$)/,
      /[?&]channel_id=(UC[A-Za-z0-9_-]{20,30})(?:["'&#]|$)/,
      /"(?:externalId|channelId|browseId)"\s*:\s*"(UC[A-Za-z0-9_-]{20,30})"/,
    ];
    for (const pattern of regexPatterns) {
      const match = pattern.exec(html);
      if (match) {
        channelId = match[1];
        break;
      }
    }
  }

  return { channelId, channelTitle };
}

async function fetchYoutubeChannelHtml(input: {
  url: string;
  initialRequestUrl: string;
  overallDeadline: AbortSignal;
  requestedUseProxy: boolean;
  canFallbackToProxy: boolean;
  effectiveProxyBaseUrl?: string;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
}): Promise<
  | {
      ok: true;
      html: string;
      useProxy: boolean;
      autoEnabledProxy: boolean;
    }
  | {
      ok: false;
      useProxy: boolean;
      httpStatus?: number;
      error: string;
    }
> {
  const {
    url,
    initialRequestUrl,
    overallDeadline,
    requestedUseProxy,
    canFallbackToProxy,
    effectiveProxyBaseUrl,
    authorization,
    cookie,
    userAgent,
    customHeaders,
  } = input;

  const validatedHref = validatePublicUrl(url).href;
  const hasCustomHeaders = Boolean(
    customHeaders && Object.keys(customHeaders).length > 0,
  );
  const hasSensitiveHeaders = Boolean(
    authorization || cookie || hasCustomHeaders,
  );
  const forwardSensitive =
    hasSensitiveHeaders && isSameHttpOrigin(validatedHref, initialRequestUrl);
  const headers: Record<string, string> = {
    'User-Agent': userAgent?.trim() || 'FeedMeMaybe/1.0 RSS Reader',
    Accept: 'text/html, application/xhtml+xml, application/xml;q=0.8',
  };
  if (forwardSensitive && authorization) {
    headers['Authorization'] = authorization;
  }
  if (forwardSensitive && cookie) {
    headers['Cookie'] = cookie;
  }
  if (forwardSensitive && hasCustomHeaders) {
    applyCustomHeadersToRecord(headers, customHeaders, {
      hasAuthorization: Boolean(authorization),
    });
  }
  const sensitiveHeaders =
    forwardSensitive && customHeaders ? Object.keys(customHeaders) : undefined;

  const allowedContentTypes = [
    'text/html',
    'application/xhtml+xml',
    'text/plain',
  ];

  const runFetch = async (proxyUrl?: string) => {
    const signal = AbortSignal.any([
      overallDeadline,
      AbortSignal.timeout(PLATFORM_ATTEMPT_TIMEOUT_MS),
    ]);
    const { response } = await fetchSafe(
      validatedHref,
      { headers, signal },
      {
        proxyBaseUrl: proxyUrl,
        maxBytes: MAX_FEED_RESPONSE_BYTES,
        allowedContentTypes,
        ...(sensitiveHeaders && sensitiveHeaders.length > 0
          ? { sensitiveHeaders }
          : {}),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false as const,
        httpStatus: response.status,
        error: `HTTP error ${response.status}`,
      };
    }
    const html = await readResponseText(response, MAX_FEED_RESPONSE_BYTES);
    return { ok: true as const, html };
  };

  let useProxy = Boolean(
    !hasSensitiveHeaders && requestedUseProxy && effectiveProxyBaseUrl,
  );
  let autoEnabledProxy = false;

  try {
    const initial = await runFetch(
      useProxy ? effectiveProxyBaseUrl : undefined,
    );
    if (initial.ok) {
      return {
        ok: true,
        html: initial.html,
        useProxy,
        autoEnabledProxy,
      };
    }
    if (
      !useProxy &&
      !hasSensitiveHeaders &&
      canFallbackToProxy &&
      effectiveProxyBaseUrl &&
      !overallDeadline.aborted
    ) {
      const proxied = await runFetch(effectiveProxyBaseUrl);
      if (proxied.ok) {
        return {
          ok: true,
          html: proxied.html,
          useProxy: true,
          autoEnabledProxy: true,
        };
      }
    }
    return {
      ok: false,
      useProxy,
      httpStatus: initial.httpStatus,
      error: initial.error,
    };
  } catch (err) {
    if (
      !useProxy &&
      !hasSensitiveHeaders &&
      canFallbackToProxy &&
      effectiveProxyBaseUrl &&
      !overallDeadline.aborted
    ) {
      try {
        const proxied = await runFetch(effectiveProxyBaseUrl);
        if (proxied.ok) {
          useProxy = true;
          autoEnabledProxy = true;
          return {
            ok: true,
            html: proxied.html,
            useProxy,
            autoEnabledProxy,
          };
        }
      } catch {
        // Keep original error below
      }
    }
    return {
      ok: false,
      useProxy,
      error:
        err instanceof Error ? err.message : 'Failed to fetch channel page',
    };
  }
}

function buildGithubSpecs(parsed: URL): {
  kind: 'profile' | 'repo';
  specs: SynthesizedSpec[];
} | null {
  if (/\.(?:atom|rss|xml|json)$/i.test(parsed.pathname)) {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const firstLower = segments[0].toLowerCase();
  if (GITHUB_RESERVED_SEGMENTS.has(firstLower)) return null;

  const baseOrigin =
    parsed.hostname.toLowerCase() === 'github.com'
      ? parsed.origin
      : `${parsed.protocol}//github.com`;

  if (segments.length === 1) {
    const user = segments[0];
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(user)) return null;
    return {
      kind: 'profile',
      specs: [
        {
          url: `${baseOrigin}/${encodeURIComponent(user)}.atom`,
          streamLabel: 'User activity',
          mimeType: 'application/atom+xml',
          formatHint: 'atom',
        },
      ],
    };
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (
    !repo ||
    !/^[a-z0-9_.-]+$/i.test(owner) ||
    !/^[a-z0-9_.-]+$/i.test(repo)
  ) {
    return null;
  }

  const subroute = segments[2]?.toLowerCase();
  if (
    subroute &&
    subroute !== 'releases' &&
    subroute !== 'commits' &&
    subroute !== 'tags' &&
    subroute !== 'tree'
  ) {
    return null;
  }

  const repoBase = `${baseOrigin}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repoSlug = `${owner}/${repo}`;

  const branchSegments =
    (subroute === 'commits' || subroute === 'tree') && segments.length > 3
      ? segments.slice(3)
      : [];
  const encodedBranch = branchSegments.map(encodeURIComponent).join('/');
  const branchLabel = branchSegments.join('/');

  const releasesSpec: SynthesizedSpec = {
    url: `${repoBase}/releases.atom`,
    streamLabel: 'Releases',
    linkTitle: `${repoSlug} — Releases`,
    mimeType: 'application/atom+xml',
    formatHint: 'atom',
  };
  const commitsSpec: SynthesizedSpec = {
    url: encodedBranch
      ? `${repoBase}/commits/${encodedBranch}.atom`
      : `${repoBase}/commits.atom`,
    streamLabel: 'Commits',
    linkTitle: branchLabel
      ? `${repoSlug} (${branchLabel}) — Commits`
      : `${repoSlug} — Commits`,
    mimeType: 'application/atom+xml',
    formatHint: 'atom',
  };
  const tagsSpec: SynthesizedSpec = {
    url: `${repoBase}/tags.atom`,
    streamLabel: 'Tags',
    linkTitle: `${repoSlug} — Tags`,
    mimeType: 'application/atom+xml',
    formatHint: 'atom',
  };

  if (subroute === 'commits') {
    return { kind: 'repo', specs: [commitsSpec, releasesSpec, tagsSpec] };
  }
  if (subroute === 'tags') {
    return { kind: 'repo', specs: [tagsSpec, releasesSpec, commitsSpec] };
  }
  return { kind: 'repo', specs: [releasesSpec, commitsSpec, tagsSpec] };
}

function buildMediumSpecs(parsed: URL): SynthesizedSpec[] | null {
  if (!isMediumHost(parsed.hostname)) return null;
  if (
    /^\/feed(?:\/|$)/i.test(parsed.pathname) ||
    /\.(?:rss|atom|xml|json)$/i.test(parsed.pathname)
  ) {
    return null;
  }

  if (isMediumSubdomainHost(parsed.hostname)) {
    return [
      {
        url: `https://${parsed.hostname.toLowerCase()}/feed`,
        streamLabel: 'Profile',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const first = segments[0];
  const firstLower = first.toLowerCase();

  if (first.startsWith('@')) {
    const handle = safeDecodePathSegment(first.slice(1));
    if (!handle || !/^[a-z0-9_.-]+$/i.test(handle)) return null;
    return [
      {
        url: `https://medium.com/feed/@${encodeURIComponent(handle)}`,
        streamLabel: 'Profile',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  if (firstLower === 'tag' || firstLower === 'topic') {
    if (segments.length < 2) return null;
    const tag = safeDecodePathSegment(segments[1]);
    if (!tag) return null;
    return [
      {
        url: `https://medium.com/feed/tag/${encodeURIComponent(tag)}`,
        streamLabel: 'Tag',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  if (MEDIUM_RESERVED_SEGMENTS.has(firstLower)) return null;

  const publication = safeDecodePathSegment(first);
  if (!publication || !/^[a-z0-9][a-z0-9_.-]*$/i.test(publication)) return null;

  if (segments.length >= 3 && segments[1].toLowerCase() === 'tagged') {
    const tag = safeDecodePathSegment(segments[2]);
    if (!tag) return null;
    return [
      {
        url: `https://medium.com/feed/${encodeURIComponent(publication)}/tagged/${encodeURIComponent(tag)}`,
        streamLabel: 'Publication tag',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  return [
    {
      url: `https://medium.com/feed/${encodeURIComponent(publication)}`,
      streamLabel: 'Publication',
      mimeType: 'application/rss+xml',
      formatHint: 'rss',
    },
  ];
}

function buildGitlabSpecs(parsed: URL): {
  kind: 'profile' | 'repo';
  specs: SynthesizedSpec[];
} | null {
  if (!isGitlabHost(parsed.hostname)) return null;
  if (
    /\.(?:atom|rss|xml|json)$/i.test(parsed.pathname) ||
    parsed.searchParams.get('format')?.toLowerCase() === 'atom'
  ) {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const firstLower = segments[0].toLowerCase();
  if (firstLower === '-' || GITLAB_RESERVED_SEGMENTS.has(firstLower)) {
    return null;
  }

  if (segments.length === 1) {
    const user = segments[0];
    if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(user)) return null;
    return {
      kind: 'profile',
      specs: [
        {
          url: `https://gitlab.com/${encodeURIComponent(user)}.atom`,
          streamLabel: 'User activity',
          mimeType: 'application/atom+xml',
          formatHint: 'atom',
        },
      ],
    };
  }

  const dashIndex = segments.indexOf('-');
  const rawProjectSegments =
    dashIndex === -1 ? segments : segments.slice(0, dashIndex);
  if (rawProjectSegments.length < 2) return null;

  const afterDash = dashIndex === -1 ? [] : segments.slice(dashIndex + 1);
  if (dashIndex !== -1 && afterDash.length === 0) return null;

  const subroute = afterDash[0]?.toLowerCase();
  if (
    subroute &&
    subroute !== 'releases' &&
    subroute !== 'commits' &&
    subroute !== 'tags' &&
    subroute !== 'tree'
  ) {
    return null;
  }

  const projectSegments = [...rawProjectSegments];
  const lastProjectSegment = projectSegments[
    projectSegments.length - 1
  ].replace(/\.git$/i, '');
  projectSegments[projectSegments.length - 1] = lastProjectSegment;

  for (const segment of projectSegments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      !/^[a-z0-9_.-]+$/i.test(segment)
    ) {
      return null;
    }
  }

  const projectBase = `https://gitlab.com/${projectSegments.map(encodeURIComponent).join('/')}`;
  const projectSlug = projectSegments.join('/');

  const rawBranchSegments =
    (subroute === 'commits' || subroute === 'tree') && afterDash.length > 1
      ? afterDash.slice(1)
      : [];
  const branchSegments: string[] = [];
  for (const segment of rawBranchSegments) {
    const decoded = safeDecodePathSegment(segment);
    if (!decoded || decoded === '.' || decoded === '..') {
      return null;
    }
    branchSegments.push(decoded);
  }
  const encodedBranch = branchSegments.map(encodeURIComponent).join('/');
  const branchLabel = branchSegments.join('/');

  const releasesSpec: SynthesizedSpec = {
    url: `${projectBase}/-/releases.atom`,
    streamLabel: 'Releases',
    linkTitle: `${projectSlug} — Releases`,
    mimeType: 'application/atom+xml',
    formatHint: 'atom',
  };
  const commitsSpec: SynthesizedSpec = {
    url: encodedBranch
      ? `${projectBase}/-/commits/${encodedBranch}?format=atom`
      : `${projectBase}/-/commits/HEAD?format=atom`,
    streamLabel: 'Commits',
    linkTitle: branchLabel
      ? `${projectSlug} (${branchLabel}) — Commits`
      : `${projectSlug} — Commits`,
    mimeType: 'application/atom+xml',
    formatHint: 'atom',
  };
  const tagsSpec: SynthesizedSpec = {
    url: `${projectBase}/-/tags?format=atom`,
    streamLabel: 'Tags',
    linkTitle: `${projectSlug} — Tags`,
    mimeType: 'application/atom+xml',
    formatHint: 'atom',
  };

  if (subroute === 'commits') {
    return { kind: 'repo', specs: [commitsSpec, releasesSpec, tagsSpec] };
  }
  if (subroute === 'tags') {
    return { kind: 'repo', specs: [tagsSpec, releasesSpec, commitsSpec] };
  }
  return { kind: 'repo', specs: [releasesSpec, commitsSpec, tagsSpec] };
}

function buildCodebergSpecs(parsed: URL): {
  kind: 'profile' | 'repo';
  specs: SynthesizedSpec[];
} | null {
  if (!isCodebergHost(parsed.hostname)) return null;
  if (/\.(?:rss|atom|xml|json)$/i.test(parsed.pathname)) {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const firstLower = segments[0].toLowerCase();
  if (CODEBERG_RESERVED_SEGMENTS.has(firstLower)) return null;

  if (segments.length === 1) {
    const user = segments[0];
    if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(user)) return null;
    return {
      kind: 'profile',
      specs: [
        {
          url: `https://codeberg.org/${encodeURIComponent(user)}.atom`,
          streamLabel: 'User activity',
          mimeType: 'application/atom+xml',
          formatHint: 'atom',
        },
      ],
    };
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    !/^[a-z0-9_.-]+$/i.test(owner) ||
    !/^[a-z0-9_.-]+$/i.test(repo)
  ) {
    return null;
  }

  const subroute = segments[2]?.toLowerCase();
  if (
    subroute &&
    subroute !== 'releases' &&
    subroute !== 'tags' &&
    subroute !== 'commits' &&
    subroute !== 'src'
  ) {
    return null;
  }

  const repoBase = `https://codeberg.org/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repoSlug = `${owner}/${repo}`;

  const releasesSpec: SynthesizedSpec = {
    url: `${repoBase}/releases.rss`,
    streamLabel: 'Releases',
    linkTitle: `${repoSlug} — Releases`,
    mimeType: 'application/rss+xml',
    formatHint: 'rss',
  };
  const tagsSpec: SynthesizedSpec = {
    url: `${repoBase}/tags.rss`,
    streamLabel: 'Tags',
    linkTitle: `${repoSlug} — Tags`,
    mimeType: 'application/rss+xml',
    formatHint: 'rss',
  };

  if (subroute === 'tags') {
    return { kind: 'repo', specs: [tagsSpec, releasesSpec] };
  }
  return { kind: 'repo', specs: [releasesSpec, tagsSpec] };
}

function buildMastodonSpecs(parsed: URL): SynthesizedSpec[] | null {
  if (isNonMastodonHandleHost(parsed.hostname)) return null;
  if (/\.(?:rss|atom|xml|json)$/i.test(parsed.pathname)) return null;

  const atProfileMatch = /^\/(@[a-z0-9_.-]+)\/?$/i.exec(parsed.pathname);
  if (atProfileMatch) {
    return [
      {
        url: `${parsed.origin}/${atProfileMatch[1]}.rss`,
        streamLabel: 'Profile',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  const usersProfileMatch = /^\/users\/([a-z0-9_.-]+)\/?$/i.exec(
    parsed.pathname,
  );
  if (usersProfileMatch) {
    const username = usersProfileMatch[1];
    return [
      {
        url: `${parsed.origin}/@${username}.rss`,
        streamLabel: 'Profile',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
      {
        url: `${parsed.origin}/users/${username}.rss`,
        streamLabel: 'Profile',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  const tagMatch = /^\/tags\/([^/?#]+)\/?$/i.exec(parsed.pathname);
  if (tagMatch) {
    return [
      {
        url: `${parsed.origin}/tags/${tagMatch[1]}.rss`,
        streamLabel: 'Hashtag',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  return null;
}

function buildBlueskySpecs(parsed: URL): SynthesizedSpec[] | null {
  if (!isBlueskyHost(parsed.hostname)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2 || segments[0].toLowerCase() !== 'profile') {
    return null;
  }

  // Skip synthesis when the URL already targets the profile RSS feed directly
  if (segments.length === 3 && segments[2].toLowerCase() === 'rss') {
    return null;
  }

  const actor = extractBlueskyActor(segments[1]);
  if (!actor) return null;

  return [
    {
      url: `https://bsky.app/profile/${actor}/rss`,
      streamLabel: 'Profile',
      mimeType: 'application/rss+xml',
      formatHint: 'rss',
    },
  ];
}

function buildSubstackSpecs(parsed: URL): SynthesizedSpec[] | null {
  const lowerHost = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  let rawSlug: string | null = null;

  if (lowerHost === 'substack.com' || lowerHost === 'www.substack.com') {
    if (segments.length >= 1 && segments[0].startsWith('@')) {
      rawSlug = safeDecodePathSegment(segments[0].slice(1));
    }
  } else if (lowerHost === 'open.substack.com') {
    if (segments.length >= 2 && segments[0].toLowerCase() === 'pub') {
      rawSlug = safeDecodePathSegment(segments[1]);
    }
  } else {
    return null;
  }

  if (!rawSlug) return null;
  const slug = rawSlug.toLowerCase();
  if (
    slug === 'www' ||
    slug === 'open' ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)
  ) {
    return null;
  }

  return [
    {
      url: `https://${slug}.substack.com/feed`,
      streamLabel: 'Publication',
      mimeType: 'application/rss+xml',
      formatHint: 'rss',
    },
  ];
}

function buildArxivSpecs(parsed: URL): SynthesizedSpec[] | null {
  if (!isArxivHost(parsed.hostname)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2 || segments.length > 3) return null;
  if (segments[0].toLowerCase() !== 'list') return null;

  if (segments.length === 3) {
    const suffix = segments[2].toLowerCase();
    if (suffix !== 'recent' && suffix !== 'new' && suffix !== 'current') {
      return null;
    }
  }

  const category = extractArxivCategorySlug(segments[1]);
  if (!category) return null;

  return [
    {
      url: `https://rss.arxiv.org/rss/${category}`,
      streamLabel: 'RSS 2.0',
      linkTitle: `arXiv ${category} — RSS 2.0`,
      mimeType: 'application/rss+xml',
      formatHint: 'rss',
    },
    {
      url: `https://rss.arxiv.org/atom/${category}`,
      streamLabel: 'Atom',
      linkTitle: `arXiv ${category} — Atom`,
      mimeType: 'application/atom+xml',
      formatHint: 'atom',
    },
  ];
}

function buildLobstersUserSpecs(
  user: string,
  preferComments = false,
): SynthesizedSpec[] {
  const encodedUser = encodeURIComponent(user);
  const storiesSpec: SynthesizedSpec = {
    url: `https://lobste.rs/~${encodedUser}/stories.rss`,
    streamLabel: 'User stories',
    mimeType: 'application/rss+xml',
    formatHint: 'rss',
  };
  const commentsSpec: SynthesizedSpec = {
    url: `https://lobste.rs/~${encodedUser}/comments.rss`,
    streamLabel: 'User comments',
    mimeType: 'application/rss+xml',
    formatHint: 'rss',
  };
  return preferComments
    ? [commentsSpec, storiesSpec]
    : [storiesSpec, commentsSpec];
}

function buildLobstersSpecs(parsed: URL): SynthesizedSpec[] | null {
  if (!isLobstersHost(parsed.hostname)) return null;
  if (/\.(?:rss|atom|xml|json)\/?$/i.test(parsed.pathname)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return [
      {
        url: 'https://lobste.rs/rss',
        streamLabel: 'Front page',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  if (segments.length === 1) {
    const first = segments[0].toLowerCase();
    if (first === 'newest') {
      return [
        {
          url: 'https://lobste.rs/newest.rss',
          streamLabel: 'Newest',
          mimeType: 'application/rss+xml',
          formatHint: 'rss',
        },
      ];
    }
    const tildeUser = extractLobstersTildeUserSlug(segments[0]);
    if (tildeUser) {
      return buildLobstersUserSpecs(tildeUser);
    }
    return null;
  }

  if (segments.length === 2) {
    const prefix = segments[0].toLowerCase();
    if (prefix === 't') {
      const tag = extractLobstersTagSlug(segments[1]);
      if (!tag) return null;
      return [
        {
          url: `https://lobste.rs/t/${tag}.rss`,
          streamLabel: 'Tag',
          mimeType: 'application/rss+xml',
          formatHint: 'rss',
        },
      ];
    }
    if (prefix === 'domains') {
      const domain = extractLobstersDomainSlug(segments[1]);
      if (!domain) return null;
      return [
        {
          url: `https://lobste.rs/domains/${domain}.rss`,
          streamLabel: 'Domain',
          mimeType: 'application/rss+xml',
          formatHint: 'rss',
        },
      ];
    }
    if (prefix === 'u') {
      const user = extractLobstersUserSlug(segments[1]);
      if (!user) return null;
      return buildLobstersUserSpecs(user);
    }
    const tildeUser = extractLobstersTildeUserSlug(segments[0]);
    if (tildeUser) {
      const sub = segments[1].toLowerCase();
      if (sub === 'stories') {
        return buildLobstersUserSpecs(tildeUser, false);
      }
      if (sub === 'comments') {
        return buildLobstersUserSpecs(tildeUser, true);
      }
    }
  }

  return null;
}

function buildHackerNewsSpecs(parsed: URL): SynthesizedSpec[] | null {
  if (!isHackerNewsHost(parsed.hostname)) return null;
  if (/\.(?:rss|atom|xml|json)\/?$/i.test(parsed.pathname)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length > 1) return null;

  const view = segments[0]?.toLowerCase() ?? '';
  if (view === 'rss') return null;

  const officialSpec: SynthesizedSpec = {
    url: 'https://news.ycombinator.com/rss',
    streamLabel: 'Front page',
    linkTitle: 'Hacker News — Front page',
    mimeType: 'application/rss+xml',
    formatHint: 'rss',
  };

  if (view === '' || view === 'news' || view === 'front') {
    return [officialSpec];
  }

  if (view === 'newest') {
    return [
      officialSpec,
      {
        url: 'https://hnrss.org/newest',
        streamLabel: 'Newest',
        linkTitle: 'Hacker News (hnrss) — Newest',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  if (view === 'ask') {
    return [
      officialSpec,
      {
        url: 'https://hnrss.org/ask',
        streamLabel: 'Ask HN',
        linkTitle: 'Hacker News (hnrss) — Ask HN',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  if (view === 'show') {
    return [
      officialSpec,
      {
        url: 'https://hnrss.org/show',
        streamLabel: 'Show HN',
        linkTitle: 'Hacker News (hnrss) — Show HN',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  return null;
}

function buildLemmySpecs(parsed: URL): SynthesizedSpec[] | null {
  if (isNonLemmyHost(parsed.hostname)) return null;
  if (/\.(?:rss|atom|xml|json)\/?$/i.test(parsed.pathname)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 2) return null;

  const prefix = segments[0].toLowerCase();
  const actor = extractLemmyActorSlug(segments[1]);
  if (!actor) return null;

  if (prefix === 'c') {
    return [
      {
        url: `${parsed.origin}/feeds/c/${actor}.xml?sort=Active`,
        streamLabel: 'Community',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  if (prefix === 'u') {
    return [
      {
        url: `${parsed.origin}/feeds/u/${actor}.xml`,
        streamLabel: 'User',
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
  }

  return null;
}

function extractApplePodcastId(parsed: URL): string | null {
  if (!isApplePodcastsHost(parsed.hostname)) return null;
  const match = /\/id(\d{1,20})(?:\/|$)/i.exec(parsed.pathname);
  return match ? match[1] : null;
}

const DEFAULT_APPLE_PODCAST_SEARCH_LIMIT = 10;
const MAX_APPLE_PODCAST_SEARCH_LIMIT = 10;

export type ApplePodcastSearchItem = {
  title: string;
  author: string;
  genre: string;
  artworkUrl: string;
  feedUrl: string;
};

export type ApplePodcastSearchOutcome =
  | {
      ok: true;
      results: ApplePodcastSearchItem[];
      useProxy: boolean;
      autoEnabledProxy: boolean;
    }
  | {
      ok: false;
      useProxy: boolean;
      httpStatus?: number;
      error: string;
      errorCode?: SafeFetchError['code'];
    };

async function fetchAppleItunesJson(input: {
  url: string;
  operationLabel: string;
  overallDeadline: AbortSignal;
  requestedUseProxy: boolean;
  canFallbackToProxy: boolean;
  effectiveProxyBaseUrl?: string;
  userAgent?: string;
}): Promise<
  | {
      ok: true;
      payload: unknown;
      useProxy: boolean;
      autoEnabledProxy: boolean;
    }
  | {
      ok: false;
      useProxy: boolean;
      httpStatus?: number;
      error: string;
      errorCode?: SafeFetchError['code'];
    }
> {
  const {
    url,
    operationLabel,
    overallDeadline,
    requestedUseProxy,
    canFallbackToProxy,
    effectiveProxyBaseUrl,
    userAgent,
  } = input;

  const validatedUrl = validatePublicUrl(url).href;

  // Never forward user Authorization or Cookie headers to itunes.apple.com
  const headers: Record<string, string> = {
    'User-Agent': userAgent?.trim() || 'FeedMeMaybe/1.0 RSS Reader',
    Accept: 'application/json, text/javascript;q=0.9, text/plain;q=0.8',
  };
  const allowedContentTypes = [
    'application/json',
    'text/javascript',
    'text/plain',
  ];

  const runFetch = async (proxyUrl?: string) => {
    const signal = AbortSignal.any([
      overallDeadline,
      AbortSignal.timeout(PLATFORM_ATTEMPT_TIMEOUT_MS),
    ]);
    const { response } = await fetchSafe(
      validatedUrl,
      { headers, signal },
      {
        proxyBaseUrl: proxyUrl,
        maxBytes: MAX_JSON_RESPONSE_BYTES,
        allowedContentTypes,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false as const,
        httpStatus: response.status,
        error: `${operationLabel} failed with HTTP error ${response.status}`,
      };
    }
    const text = await readResponseText(response, MAX_JSON_RESPONSE_BYTES);
    return { ok: true as const, text };
  };

  let useProxy = Boolean(requestedUseProxy && effectiveProxyBaseUrl);
  let autoEnabledProxy = false;
  let bodyText: string | null = null;
  let failureHttpStatus: number | undefined;
  let failureError = `Failed to complete ${operationLabel.toLowerCase()}`;
  let failureErrorCode: SafeFetchError['code'] | undefined;

  try {
    const initial = await runFetch(
      useProxy ? effectiveProxyBaseUrl : undefined,
    );
    if (initial.ok) {
      bodyText = initial.text;
    } else {
      failureHttpStatus = initial.httpStatus;
      failureError = initial.error;
      if (
        !useProxy &&
        canFallbackToProxy &&
        effectiveProxyBaseUrl &&
        !overallDeadline.aborted
      ) {
        try {
          const proxied = await runFetch(effectiveProxyBaseUrl);
          if (proxied.ok) {
            bodyText = proxied.text;
            useProxy = true;
            autoEnabledProxy = true;
          }
        } catch {
          // Keep original error
        }
      }
    }
  } catch (err) {
    failureError =
      err instanceof Error
        ? err.message
        : `Failed to complete ${operationLabel.toLowerCase()}`;
    if (err instanceof SafeFetchError) {
      failureErrorCode = err.code;
    }
    if (
      !useProxy &&
      canFallbackToProxy &&
      effectiveProxyBaseUrl &&
      !overallDeadline.aborted &&
      failureErrorCode !== 'invalid_url' &&
      failureErrorCode !== 'private_network'
    ) {
      try {
        const proxied = await runFetch(effectiveProxyBaseUrl);
        if (proxied.ok) {
          bodyText = proxied.text;
          useProxy = true;
          autoEnabledProxy = true;
        }
      } catch {
        // Keep original error
      }
    }
  }

  if (bodyText === null) {
    return {
      ok: false,
      useProxy,
      ...(failureHttpStatus ? { httpStatus: failureHttpStatus } : {}),
      ...(failureErrorCode ? { errorCode: failureErrorCode } : {}),
      error: failureError,
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      useProxy,
      error: `${operationLabel} returned invalid JSON.`,
    };
  }

  return {
    ok: true,
    payload,
    useProxy,
    autoEnabledProxy,
  };
}

function tryValidatePublicHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = validatePublicUrl(trimmed);
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export async function searchApplePodcasts(input: {
  query: string;
  limit?: number;
  overallDeadline?: AbortSignal;
  requestedUseProxy?: boolean;
  canFallbackToProxy?: boolean;
  effectiveProxyBaseUrl?: string;
  userAgent?: string;
}): Promise<ApplePodcastSearchOutcome> {
  const trimmedQuery = input.query.trim();
  if (!trimmedQuery) {
    return {
      ok: true,
      results: [],
      useProxy: false,
      autoEnabledProxy: false,
    };
  }

  const rawLimit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.floor(input.limit)
      : DEFAULT_APPLE_PODCAST_SEARCH_LIMIT;
  const boundedLimit = Math.min(
    MAX_APPLE_PODCAST_SEARCH_LIMIT,
    Math.max(1, rawLimit),
  );

  const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(trimmedQuery)}&media=podcast&entity=podcast&limit=${boundedLimit}`;
  const fetched = await fetchAppleItunesJson({
    url: searchUrl,
    operationLabel: 'Apple Podcasts search',
    overallDeadline:
      input.overallDeadline ?? AbortSignal.timeout(PLATFORM_ATTEMPT_TIMEOUT_MS),
    requestedUseProxy: Boolean(input.requestedUseProxy),
    canFallbackToProxy: Boolean(input.canFallbackToProxy),
    effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
    userAgent: input.userAgent,
  });

  if (!fetched.ok) {
    return fetched;
  }

  const rawResults =
    fetched.payload &&
    typeof fetched.payload === 'object' &&
    Array.isArray((fetched.payload as { results?: unknown }).results)
      ? ((fetched.payload as { results: unknown[] }).results as Record<
          string,
          unknown
        >[])
      : [];

  const results: ApplePodcastSearchItem[] = [];
  const seenFeedUrls = new Set<string>();

  for (const entry of rawResults) {
    if (!entry || typeof entry !== 'object') continue;
    const validatedFeedUrl = tryValidatePublicHttpUrl(entry.feedUrl);
    if (!validatedFeedUrl) continue;
    if (seenFeedUrls.has(validatedFeedUrl)) continue;
    seenFeedUrls.add(validatedFeedUrl);

    const rawTitle =
      typeof entry.collectionName === 'string' && entry.collectionName.trim()
        ? entry.collectionName
        : typeof entry.trackName === 'string'
          ? entry.trackName
          : '';
    const title = coerceText(rawTitle) || validatedFeedUrl;

    const author = coerceText(
      typeof entry.artistName === 'string' ? entry.artistName : '',
    );

    const firstGenre = Array.isArray(entry.genres)
      ? entry.genres.find(
          (genre): genre is string =>
            typeof genre === 'string' && genre.trim().length > 0,
        )
      : undefined;
    const genre = coerceText(
      typeof entry.primaryGenreName === 'string' &&
        entry.primaryGenreName.trim()
        ? entry.primaryGenreName
        : (firstGenre ?? ''),
    );

    const artworkUrl =
      tryValidatePublicHttpUrl(entry.artworkUrl100) ??
      tryValidatePublicHttpUrl(entry.artworkUrl60) ??
      tryValidatePublicHttpUrl(entry.artworkUrl600) ??
      '';

    results.push({
      title,
      author,
      genre,
      artworkUrl,
      feedUrl: validatedFeedUrl,
    });

    if (results.length >= boundedLimit) break;
  }

  return {
    ok: true,
    results,
    useProxy: fetched.useProxy,
    autoEnabledProxy: fetched.autoEnabledProxy,
  };
}

async function fetchApplePodcastLookup(input: {
  podcastId: string;
  overallDeadline: AbortSignal;
  requestedUseProxy: boolean;
  canFallbackToProxy: boolean;
  effectiveProxyBaseUrl?: string;
  userAgent?: string;
}): Promise<
  | {
      ok: true;
      feedUrl: string;
      collectionName: string;
      useProxy: boolean;
      autoEnabledProxy: boolean;
    }
  | {
      ok: false;
      useProxy: boolean;
      httpStatus?: number;
      error: string;
      errorCode?: SafeFetchError['code'];
    }
> {
  const {
    podcastId,
    overallDeadline,
    requestedUseProxy,
    canFallbackToProxy,
    effectiveProxyBaseUrl,
    userAgent,
  } = input;

  const fetched = await fetchAppleItunesJson({
    url: `https://itunes.apple.com/lookup?id=${encodeURIComponent(podcastId)}&entity=podcast`,
    operationLabel: 'Apple Podcasts lookup',
    overallDeadline,
    requestedUseProxy,
    canFallbackToProxy,
    effectiveProxyBaseUrl,
    userAgent,
  });

  if (!fetched.ok) {
    return fetched;
  }

  const { payload, useProxy, autoEnabledProxy } = fetched;

  const results =
    payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as { results?: unknown }).results)
      ? ((payload as { results: unknown[] }).results as Record<
          string,
          unknown
        >[])
      : [];

  const podcastEntry =
    results.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        typeof entry.feedUrl === 'string' &&
        entry.feedUrl.trim().length > 0 &&
        (entry.kind === 'podcast' || entry.wrapperType === 'track'),
    ) ??
    results.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        typeof entry.feedUrl === 'string' &&
        entry.feedUrl.trim().length > 0,
    );

  if (!podcastEntry || typeof podcastEntry.feedUrl !== 'string') {
    return {
      ok: false,
      useProxy,
      error:
        'Apple Podcasts did not return a public RSS feed URL for this show.',
    };
  }

  const rawFeedUrl = podcastEntry.feedUrl.trim();
  const collectionName = coerceText(
    typeof podcastEntry.collectionName === 'string'
      ? podcastEntry.collectionName
      : typeof podcastEntry.trackName === 'string'
        ? podcastEntry.trackName
        : '',
  );

  return {
    ok: true,
    feedUrl: rawFeedUrl,
    collectionName,
    useProxy,
    autoEnabledProxy,
  };
}

export async function tryDiscoverPlatformSource(input: {
  url: string;
  discover: boolean;
  overallDeadline: AbortSignal;
  requestedUseProxy: boolean;
  canFallbackToProxy: boolean;
  effectiveProxyBaseUrl?: string;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
}): Promise<PlatformDiscoveryResult> {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return { handled: false };
  }

  // 1. YouTube playlists (supported with or without discover flag) and channels (discover mode)
  if (isYoutubeHost(parsed.hostname)) {
    if (parsed.pathname === '/feeds/videos.xml') {
      return { handled: false };
    }

    const listId = parsed.searchParams.get('list')?.trim() || '';
    if (
      listId &&
      /^[A-Za-z0-9_-]{2,128}$/.test(listId) &&
      (parsed.pathname === '/playlist' ||
        parsed.pathname === '/watch' ||
        parsed.hostname.toLowerCase() === 'youtu.be')
    ) {
      const specs: SynthesizedSpec[] = [
        {
          url: `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}`,
          streamLabel: 'Playlist',
          mimeType: 'application/atom+xml',
          formatHint: 'atom',
        },
      ];
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });
      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return {
        handled: true,
        ok: false,
        useProxy: input.requestedUseProxy,
        error: 'YouTube did not return a readable feed for this playlist.',
        fetchResult: {
          success: false,
          items: [],
          error: 'YouTube did not return a readable feed for this playlist.',
        },
      };
    }

    if (input.discover) {
      const isYoutuBeHost = parsed.hostname.toLowerCase() === 'youtu.be';
      const directChannelMatch = !isYoutuBeHost
        ? /^\/channel\/(UC[A-Za-z0-9_-]{20,30})(?:\/|$)/.exec(parsed.pathname)
        : null;
      const handleMatch = !isYoutuBeHost
        ? /^\/@([A-Za-z0-9_.-]+)(?:\/|$)/.exec(parsed.pathname)
        : null;
      const isChannelPath =
        !isYoutuBeHost &&
        (Boolean(directChannelMatch) ||
          Boolean(handleMatch) ||
          /^\/(?:c|user)\/[A-Za-z0-9_.-]+(?:\/|$)/i.test(parsed.pathname));

      let videoPageUrl: string | null = null;
      if (!isChannelPath && !listId) {
        if (isYoutuBeHost) {
          const segments = parsed.pathname.split('/').filter(Boolean);
          if (
            segments.length === 1 &&
            /^[A-Za-z0-9_-]{2,64}$/.test(segments[0])
          ) {
            videoPageUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(segments[0])}`;
          }
        } else if (parsed.pathname === '/watch') {
          const videoId = parsed.searchParams.get('v')?.trim() || '';
          if (videoId && /^[A-Za-z0-9_-]{2,64}$/.test(videoId)) {
            videoPageUrl = input.url;
          }
        } else if (
          /^\/(?:shorts|live)\/[A-Za-z0-9_-]{2,64}(?:\/|$)/.test(
            parsed.pathname,
          )
        ) {
          videoPageUrl = input.url;
        }
      }

      const isVideoPage = videoPageUrl !== null;

      if (isChannelPath || isVideoPage) {
        let channelId = directChannelMatch ? directChannelMatch[1] : null;
        let htmlChannelTitle = '';
        let htmlUseProxy = input.requestedUseProxy;
        let htmlAutoEnabledProxy = false;

        if (!channelId) {
          const pageFetch = await fetchYoutubeChannelHtml({
            url: videoPageUrl ?? input.url,
            initialRequestUrl: input.url,
            overallDeadline: input.overallDeadline,
            requestedUseProxy: input.requestedUseProxy,
            canFallbackToProxy: input.canFallbackToProxy,
            effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
            authorization: input.authorization,
            cookie: input.cookie,
            customHeaders: input.customHeaders,
            userAgent: input.userAgent,
          });
          if (!pageFetch.ok) {
            return {
              handled: true,
              ok: false,
              useProxy: pageFetch.useProxy,
              error: pageFetch.error,
              fetchResult: {
                success: false,
                items: [],
                error: pageFetch.error,
                ...(pageFetch.httpStatus
                  ? { httpStatus: pageFetch.httpStatus }
                  : {}),
              },
            };
          }
          htmlUseProxy = pageFetch.useProxy;
          htmlAutoEnabledProxy = pageFetch.autoEnabledProxy;
          const extracted = extractYoutubeChannelMetadataFromHtml(
            pageFetch.html,
          );
          channelId = extracted.channelId;
          // Video pages use the video title in <title>/og:title; rely on the Atom feed for the channel name
          htmlChannelTitle = isVideoPage ? '' : extracted.channelTitle;
        }

        if (channelId && channelId.startsWith('UC') && channelId.length > 4) {
          const suffix = channelId.slice(2);
          const specs: SynthesizedSpec[] = [
            {
              url: `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${suffix}`,
              streamLabel: 'Videos (no Shorts)',
              mimeType: 'application/atom+xml',
              formatHint: 'atom',
            },
            {
              url: `https://www.youtube.com/feeds/videos.xml?channel_id=UC${suffix}`,
              streamLabel: 'All uploads',
              mimeType: 'application/atom+xml',
              formatHint: 'atom',
            },
            {
              url: `https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${suffix}`,
              streamLabel: 'Shorts',
              mimeType: 'application/atom+xml',
              formatHint: 'atom',
            },
            {
              url: `https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${suffix}`,
              streamLabel: 'Live streams',
              mimeType: 'application/atom+xml',
              formatHint: 'atom',
            },
          ];

          const discoveredFeeds = await probeSynthesizedSpecs({
            specs,
            initialRequestUrl: input.url,
            overallDeadline: input.overallDeadline,
            requestedUseProxy: htmlUseProxy,
            canFallbackToProxy: input.canFallbackToProxy,
            effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
            authorization: input.authorization,
            cookie: input.cookie,
            customHeaders: input.customHeaders,
            userAgent: input.userAgent,
          });

          if (discoveredFeeds.length > 0) {
            const allUploadsEntry = discoveredFeeds.find(
              (entry) => entry.streamLabel === 'All uploads',
            );
            const candidateChannelTitle = [
              coerceText(allUploadsEntry?.fetchResult.title),
              htmlChannelTitle,
              ...discoveredFeeds.map((entry) =>
                coerceText(entry.fetchResult.title),
              ),
              handleMatch ? handleMatch[1] : '',
            ].find(
              (name) =>
                Boolean(name) &&
                !GENERIC_YOUTUBE_FEED_TITLES.has(name.toLowerCase()),
            );

            const titledFeeds = discoveredFeeds.map((entry) => ({
              ...entry,
              useProxy: Boolean(htmlUseProxy || entry.useProxy),
              autoEnabledProxy: Boolean(
                htmlAutoEnabledProxy || entry.autoEnabledProxy,
              ),
              linkTitle: entry.streamLabel
                ? candidateChannelTitle
                  ? `${candidateChannelTitle} — ${entry.streamLabel}`
                  : entry.streamLabel
                : entry.linkTitle,
            }));

            return {
              handled: true,
              ok: true,
              useProxy: htmlUseProxy,
              autoEnabledProxy: htmlAutoEnabledProxy,
              discoveredFeeds: titledFeeds,
              primaryFetchResult: titledFeeds[0].fetchResult,
            };
          }

          return {
            handled: true,
            ok: false,
            useProxy: htmlUseProxy,
            error: 'YouTube did not return a readable feed for this channel.',
            fetchResult: {
              success: false,
              items: [],
              error: 'YouTube did not return a readable feed for this channel.',
            },
          };
        }
      }
    }
  }

  if (!input.discover) {
    return { handled: false };
  }

  // 2. GitHub repositories and user profiles
  if (isGithubHost(parsed.hostname)) {
    const githubPlan = buildGithubSpecs(parsed);
    if (githubPlan) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: githubPlan.specs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: input.requestedUseProxy,
          autoEnabledProxy: false,
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      // Fall back to standard HTML discovery if synthesized .atom URLs did not resolve
      return { handled: false };
    }
  }

  // 3. GitLab projects (including nested groups) and user profiles
  if (isGitlabHost(parsed.hostname)) {
    const gitlabPlan = buildGitlabSpecs(parsed);
    if (gitlabPlan) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: gitlabPlan.specs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return { handled: false };
    }
  }

  // 4. Codeberg repositories and user profiles
  if (isCodebergHost(parsed.hostname)) {
    const codebergPlan = buildCodebergSpecs(parsed);
    if (codebergPlan) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: codebergPlan.specs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return { handled: false };
    }
  }

  // 5. Medium profiles, subdomains, publications, and tags
  if (isMediumHost(parsed.hostname)) {
    const mediumSpecs = buildMediumSpecs(parsed);
    if (mediumSpecs) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: mediumSpecs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return { handled: false };
    }
  }

  // 6. Substack share links (substack.com/@<handle>, open.substack.com/pub/<slug>)
  const substackSpecs = buildSubstackSpecs(parsed);
  if (substackSpecs) {
    const discoveredFeeds = await probeSynthesizedSpecs({
      specs: substackSpecs,
      initialRequestUrl: input.url,
      overallDeadline: input.overallDeadline,
      requestedUseProxy: input.requestedUseProxy,
      canFallbackToProxy: input.canFallbackToProxy,
      effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
      authorization: input.authorization,
      cookie: input.cookie,
      customHeaders: input.customHeaders,
      userAgent: input.userAgent,
    });

    if (discoveredFeeds.length > 0) {
      const first = discoveredFeeds[0];
      return {
        handled: true,
        ok: true,
        useProxy: Boolean(first.useProxy),
        autoEnabledProxy: Boolean(first.autoEnabledProxy),
        discoveredFeeds,
        primaryFetchResult: first.fetchResult,
      };
    }
    return { handled: false };
  }

  // 7. Apple Podcasts show and episode share links (podcasts.apple.com/.../id<digits>)
  const applePodcastId = extractApplePodcastId(parsed);
  if (applePodcastId) {
    const lookup = await fetchApplePodcastLookup({
      podcastId: applePodcastId,
      overallDeadline: input.overallDeadline,
      requestedUseProxy: input.requestedUseProxy,
      canFallbackToProxy: input.canFallbackToProxy,
      effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
      userAgent: input.userAgent,
    });
    if (!lookup.ok) {
      return {
        handled: true,
        ok: false,
        useProxy: lookup.useProxy,
        error: lookup.error,
        fetchResult: {
          success: false,
          items: [],
          error: lookup.error,
          ...(lookup.httpStatus ? { httpStatus: lookup.httpStatus } : {}),
          ...(lookup.errorCode ? { errorCode: lookup.errorCode } : {}),
        },
      };
    }

    let validatedFeedUrl: string;
    try {
      validatedFeedUrl = validatePublicUrl(lookup.feedUrl).href;
    } catch (err) {
      const error =
        err instanceof Error
          ? err.message
          : 'Apple Podcasts returned an invalid or private feed URL.';
      return {
        handled: true,
        ok: false,
        useProxy: lookup.useProxy,
        error,
        fetchResult: {
          success: false,
          items: [],
          error,
          ...(err instanceof SafeFetchError ? { errorCode: err.code } : {}),
        },
      };
    }

    const specs: SynthesizedSpec[] = [
      {
        url: validatedFeedUrl,
        streamLabel: 'Podcast',
        ...(lookup.collectionName ? { linkTitle: lookup.collectionName } : {}),
        mimeType: 'application/rss+xml',
        formatHint: 'rss',
      },
    ];
    // Never forward user Authorization or Cookie headers to cross-origin podcast hosts
    const discoveredFeeds = await probeSynthesizedSpecs({
      specs,
      initialRequestUrl: input.url,
      overallDeadline: input.overallDeadline,
      requestedUseProxy: input.requestedUseProxy,
      canFallbackToProxy: input.canFallbackToProxy,
      effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
      userAgent: input.userAgent,
    });

    if (discoveredFeeds.length > 0) {
      const first = discoveredFeeds[0];
      return {
        handled: true,
        ok: true,
        useProxy: Boolean(first.useProxy),
        autoEnabledProxy: Boolean(first.autoEnabledProxy),
        discoveredFeeds,
        primaryFetchResult: first.fetchResult,
      };
    }

    const error =
      'Apple Podcasts returned a feed URL, but it could not be read as a valid RSS feed.';
    return {
      handled: true,
      ok: false,
      useProxy: input.requestedUseProxy,
      error,
      fetchResult: {
        success: false,
        items: [],
        error,
      },
    };
  }

  // 8. Bluesky profile URLs (/profile/<actor> and sub-pages)
  if (isBlueskyHost(parsed.hostname)) {
    const blueskySpecs = buildBlueskySpecs(parsed);
    if (blueskySpecs) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: blueskySpecs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      // Fall back cleanly to standard discovery if synthesized profile RSS did not resolve
      return { handled: false };
    }
  }

  // 9. arXiv category and multi-category listing URLs (/list/<category>)
  if (isArxivHost(parsed.hostname)) {
    const arxivSpecs = buildArxivSpecs(parsed);
    if (arxivSpecs) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: arxivSpecs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return { handled: false };
    }
  }

  // 10. Lobste.rs front page, views, tags, domains, and users
  if (isLobstersHost(parsed.hostname)) {
    const lobstersSpecs = buildLobstersSpecs(parsed);
    if (lobstersSpecs) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: lobstersSpecs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return { handled: false };
    }
  }

  // 11. Hacker News front page and sub-views (official RSS + hnrss.org)
  if (isHackerNewsHost(parsed.hostname)) {
    const hackerNewsSpecs = buildHackerNewsSpecs(parsed);
    if (hackerNewsSpecs) {
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: hackerNewsSpecs,
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
      return { handled: false };
    }
  }

  // 12. Mastodon profile (/@user, /users/user) and hashtag (/tags/tag) URLs
  const mastodonSpecs = buildMastodonSpecs(parsed);
  if (mastodonSpecs) {
    for (const spec of mastodonSpecs) {
      if (input.overallDeadline.aborted) break;
      const discoveredFeeds = await probeSynthesizedSpecs({
        specs: [spec],
        initialRequestUrl: input.url,
        overallDeadline: input.overallDeadline,
        requestedUseProxy: input.requestedUseProxy,
        canFallbackToProxy: input.canFallbackToProxy,
        effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
        authorization: input.authorization,
        cookie: input.cookie,
        customHeaders: input.customHeaders,
        userAgent: input.userAgent,
      });

      if (discoveredFeeds.length > 0) {
        const first = discoveredFeeds[0];
        return {
          handled: true,
          ok: true,
          useProxy: Boolean(first.useProxy),
          autoEnabledProxy: Boolean(first.autoEnabledProxy),
          discoveredFeeds,
          primaryFetchResult: first.fetchResult,
        };
      }
    }
    // Fall back seamlessly to standard HTML discovery for non-Mastodon /@handle or /tags/ sites
    return { handled: false };
  }

  // 13. Lemmy community (/c/<community>) and user (/u/<user>) URLs on any public instance
  const lemmySpecs = buildLemmySpecs(parsed);
  if (lemmySpecs) {
    const discoveredFeeds = await probeSynthesizedSpecs({
      specs: lemmySpecs,
      initialRequestUrl: input.url,
      overallDeadline: input.overallDeadline,
      requestedUseProxy: input.requestedUseProxy,
      canFallbackToProxy: input.canFallbackToProxy,
      effectiveProxyBaseUrl: input.effectiveProxyBaseUrl,
      authorization: input.authorization,
      cookie: input.cookie,
      customHeaders: input.customHeaders,
      userAgent: input.userAgent,
    });

    if (discoveredFeeds.length > 0) {
      const first = discoveredFeeds[0];
      return {
        handled: true,
        ok: true,
        useProxy: Boolean(first.useProxy),
        autoEnabledProxy: Boolean(first.autoEnabledProxy),
        discoveredFeeds,
        primaryFetchResult: first.fetchResult,
      };
    }
    // Fall back seamlessly to standard HTML discovery for non-Lemmy /c/ or /u/ sites
    return { handled: false };
  }

  return { handled: false };
}
