export const MAX_INITIAL_SUBSCRIBE_URL_LENGTH = 2048;

export const SHARE_TARGET_PARAMS = [
  'share_url',
  'share_text',
  'share_title',
] as const;

export const FEED_HANDOFF_PARAMS = [
  'subscribe',
  ...SHARE_TARGET_PARAMS,
] as const;

const EXPLICIT_URL_CANDIDATE_RE =
  /(?:https?:\/\/|(?:web\+)?feed:(?:https?:\/\/|\/\/))[^\s"'<>]+/gi;

const MASTODON_HANDLE_RE =
  /^@([a-z0-9_.-]+)@((?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?)\/?$/i;

const BSKY_SOCIAL_HANDLE_RE =
  /^@?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.bsky\.social)\/?$/i;

const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;

const DID_WEB_RE =
  /^did:web:([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

const TRAILING_PUNCTUATION_RE = /[.,;:!?'"""''»›\]}>]+$/;
const LEADING_WRAPPER_RE = /^["'“‘([{<«‹]+/;
const TRAILING_HANDLE_PUNCTUATION_RE = /[.,;:!?'"”’)\]}>»›]+$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function countChar(value: string, target: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === target) count += 1;
  }
  return count;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let candidate = raw;
  while (candidate.length > 0) {
    const next = candidate.replace(TRAILING_PUNCTUATION_RE, '');
    if (next !== candidate) {
      candidate = next;
      continue;
    }
    if (
      candidate.endsWith(')') &&
      countChar(candidate, ')') > countChar(candidate, '(')
    ) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }
  return candidate;
}

function isValidHttpUrl(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_INITIAL_SUBSCRIBE_URL_LENGTH ||
    hasControlChars(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function isValidFeedCandidateUrl(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_INITIAL_SUBSCRIBE_URL_LENGTH ||
    hasControlChars(value)
  ) {
    return false;
  }

  if (/^https?:\/\//i.test(value)) {
    return isValidHttpUrl(value);
  }

  const feedHttpMatch = /^(?:web\+)?feed:(https?:\/\/.+)$/i.exec(value);
  if (feedHttpMatch) {
    return isValidHttpUrl(feedHttpMatch[1]);
  }

  const feedSlashesMatch = /^(?:web\+)?feed:\/\/(.+)$/i.exec(value);
  if (feedSlashesMatch) {
    const inner = feedSlashesMatch[1];
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(inner)) {
      return /^https?:\/\//i.test(inner) && isValidHttpUrl(inner);
    }
    const colonMatch = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(inner);
    if (colonMatch) {
      const [, prefix, rest] = colonMatch;
      const isHostPort =
        (prefix.includes('.') || prefix.toLowerCase() === 'localhost') &&
        /^\d+(?:[/?#]|$)/.test(rest);
      if (!isHostPort) {
        return false;
      }
    }
    return isValidHttpUrl(`https://${inner}`);
  }

  return false;
}

function isSupportedHandle(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_INITIAL_SUBSCRIBE_URL_LENGTH ||
    hasControlChars(value)
  ) {
    return false;
  }

  if (MASTODON_HANDLE_RE.test(value)) {
    return true;
  }

  const bskyMatch = BSKY_SOCIAL_HANDLE_RE.exec(value);
  if (bskyMatch) {
    return bskyMatch[1].length <= 253;
  }

  if (DID_PLC_RE.test(value)) {
    return true;
  }

  const didWebMatch = DID_WEB_RE.exec(value);
  if (didWebMatch) {
    const domain = didWebMatch[1];
    const tld = domain.split('.').at(-1) ?? '';
    return domain.length <= 253 && tld.length >= 2 && /[a-z]/i.test(tld);
  }

  return false;
}

export function extractFeedCandidateFromShareText(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_INITIAL_SUBSCRIBE_URL_LENGTH
  ) {
    return '';
  }

  EXPLICIT_URL_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXPLICIT_URL_CANDIDATE_RE.exec(trimmed)) !== null) {
    const candidate = trimTrailingUrlPunctuation(match[0]);
    if (isValidFeedCandidateUrl(candidate)) {
      return candidate;
    }
  }

  for (const token of trimmed.split(/\s+/)) {
    const cleaned = token
      .replace(LEADING_WRAPPER_RE, '')
      .replace(TRAILING_HANDLE_PUNCTUATION_RE, '');
    if (isSupportedHandle(cleaned)) {
      return cleaned;
    }
  }

  return '';
}

export function buildSubscribeBookmarkletHref(origin: string): string {
  if (hasControlChars(origin)) {
    return '';
  }
  const trimmed = origin.trim();
  if (trimmed.length === 0) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.hostname.length === 0
    ) {
      return '';
    }
    return `javascript:void(window.open(${JSON.stringify(`${parsed.origin}/feeds?subscribe=`)}+encodeURIComponent(location.href),'_blank','noopener'))`;
  } catch {
    return '';
  }
}

export function extractInitialSubscribeUrl(
  searchParams: URLSearchParams | null | undefined,
): string {
  if (!searchParams) return '';

  const rawSubscribeUrl = searchParams.get('subscribe')?.trim() ?? '';
  if (rawSubscribeUrl.length > 0) {
    return rawSubscribeUrl.length <= MAX_INITIAL_SUBSCRIBE_URL_LENGTH
      ? rawSubscribeUrl
      : '';
  }

  for (const param of SHARE_TARGET_PARAMS) {
    const rawValue = searchParams.get(param);
    if (!rawValue) continue;
    const candidate = extractFeedCandidateFromShareText(rawValue);
    if (candidate) {
      return candidate;
    }
  }

  return '';
}

export function hasFeedHandoffParam(
  searchParams: URLSearchParams | null | undefined,
): boolean {
  if (!searchParams) return false;
  return FEED_HANDOFF_PARAMS.some((param) =>
    Boolean(searchParams.get(param)?.trim()),
  );
}

export function stripFeedHandoffParams(searchParams: URLSearchParams): boolean {
  let removed = false;
  for (const param of FEED_HANDOFF_PARAMS) {
    if (searchParams.has(param)) {
      searchParams.delete(param);
      removed = true;
    }
  }
  return removed;
}
