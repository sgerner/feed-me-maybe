export function normalizeSourceUrl(
  value: string,
  stripTracking = false,
  preserveFragment = false,
): string {
  if (!value) return '';
  try {
    const url = new URL(value.trim());
    if (!preserveFragment) url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === 'http:' && url.port === '80') url.port = '';
    if (url.protocol === 'https:' && url.port === '443') url.port = '';

    if (stripTracking) {
      for (const key of [...url.searchParams.keys()]) {
        if (
          /^utm_/i.test(key) ||
          ['fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid'].includes(
            key.toLowerCase(),
          )
        ) {
          url.searchParams.delete(key);
        }
      }
    }

    const sortedParams = [...url.searchParams.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    url.search = '';
    for (const [key, val] of sortedParams) url.searchParams.append(key, val);

    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.href;
  } catch {
    return value.trim();
  }
}

const MASTODON_HANDLE_RE =
  /^@([a-z0-9_.-]+)@((?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?)\/?$/i;

export function normalizeExplicitFeedUriOrHandle(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  const feedHttpMatch = /^feed:(https?:\/\/.+)$/i.exec(trimmed);
  if (feedHttpMatch) {
    return feedHttpMatch[1].trim();
  }

  const feedSlashesMatch = /^feed:\/\/(.*)$/i.exec(trimmed);
  if (feedSlashesMatch) {
    const inner = feedSlashesMatch[1].trim();
    if (!inner) return trimmed;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(inner)) {
      return inner;
    }
    return `https://${inner}`;
  }

  const mastodonMatch = MASTODON_HANDLE_RE.exec(trimmed);
  if (mastodonMatch) {
    const [, username, domain] = mastodonMatch;
    return `https://${domain.toLowerCase()}/@${username}.rss`;
  }

  return trimmed;
}

export function normalizeFeedInputUrl(value: string): string {
  const trimmed = normalizeExplicitFeedUriOrHandle(value);
  if (!trimmed) return '';

  if (/^\/?(?:r|u)\//i.test(trimmed)) {
    return `https://www.reddit.com/${trimmed.replace(/^\/+/, '')}`;
  }

  if (trimmed.startsWith('/')) {
    return trimmed;
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }

  const colonMatch = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(trimmed);
  if (colonMatch) {
    const [, prefix, rest] = colonMatch;
    const isHostPort =
      (prefix.includes('.') || prefix.toLowerCase() === 'localhost') &&
      /^\d+(?:[/?#]|$)/.test(rest);
    if (!isHostPort) {
      return trimmed;
    }
  }

  return `https://${trimmed}`;
}

export function normalizeFeedSourceUrl(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return value.trim();
    }
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === 'http:' && url.port === '80') url.port = '';
    if (url.protocol === 'https:' && url.port === '443') url.port = '';
    return url.href;
  } catch {
    return value.trim();
  }
}
