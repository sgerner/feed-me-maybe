const FEED_OR_HTTP_URL_PREFIX_RE =
  /^(?:(feed:(?:\/\/)?)(https?:\/\/[\s\S]*)|(feed:\/\/)([\s\S]*)|(https?:\/\/[\s\S]*))$/i;

function stripMalformedUrlParts(raw: string): string {
  const withoutCreds = raw.replace(/\/\/[^/\s?#]+@/g, '//');
  const queryIdx = withoutCreds.indexOf('?');
  const hashIdx = withoutCreds.indexOf('#');
  const cutIdx =
    queryIdx === -1
      ? hashIdx
      : hashIdx === -1
        ? queryIdx
        : Math.min(queryIdx, hashIdx);
  return cutIdx === -1 ? withoutCreds : withoutCreds.slice(0, cutIdx);
}

function sanitizeHttpLikeUrl(rawHttpUrl: string): string {
  const withoutComplexCreds = /\/\/[^/\s?#]+@/.test(rawHttpUrl)
    ? rawHttpUrl.replace(/\/\/[^/\s?#]+@/g, '//')
    : rawHttpUrl;
  const hadCredentials = withoutComplexCreds !== rawHttpUrl;
  try {
    const parsed = new URL(withoutComplexCreds);
    const hasParsedCredentials = Boolean(parsed.username || parsed.password);
    const hasQueryOrHash = Boolean(parsed.search || parsed.hash);
    if (!hadCredentials && !hasParsedCredentials && !hasQueryOrHash) {
      return rawHttpUrl;
    }
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return stripMalformedUrlParts(withoutComplexCreds);
  }
}

/**
 * Strip embedded userinfo credentials, query parameters, and fragments from
 * HTTP(S) and feed URLs while leaving non-URL human-readable labels unchanged.
 */
export function sanitizeOutboundUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  const match = FEED_OR_HTTP_URL_PREFIX_RE.exec(trimmed);
  if (!match) {
    return rawUrl;
  }

  if (match[1] && match[2]) {
    const sanitizedInner = sanitizeHttpLikeUrl(match[2]);
    return sanitizedInner === match[2]
      ? trimmed
      : `${match[1]}${sanitizedInner}`;
  }

  if (match[3] && match[4] !== undefined) {
    const innerBody = match[4];
    if (!innerBody) return trimmed;
    const syntheticHttp = `http://${innerBody}`;
    const sanitizedSynthetic = sanitizeHttpLikeUrl(syntheticHttp);
    if (sanitizedSynthetic === syntheticHttp) {
      return trimmed;
    }
    return `${match[3]}${sanitizedSynthetic.replace(/^http:\/\//i, '')}`;
  }

  return sanitizeHttpLikeUrl(match[5] || trimmed);
}

const ESCAPED_JSON_SECRET_FIELD_RE =
  /(\\"(?:[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|cookie[_-]?header|auth[_-]?header|auth[_-]?password|password|passwd|secret|token|authorization|cookie|credentials?|signature)|key|auth|sig)\\"\s*:\s*\\")(?!\[REDACTED\]\\")[^"\\\r\n]+(\\")/gi;

const JSON_SECRET_FIELD_RE =
  /("(?:[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|cookie[_-]?header|auth[_-]?header|auth[_-]?password|password|passwd|secret|token|authorization|cookie|credentials?|signature)|key|auth|sig)"\s*:\s*")(?!\[REDACTED\]")(?:[^"\\\r\n]|\\.)+(")/gi;

const PROVIDER_KEY_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|pplx-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|csk-[A-Za-z0-9_-]{8,}|nvapi-[A-Za-z0-9_-]{8,}|fw_[A-Za-z0-9_-]{8,}|r8_[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;

const QUERY_SECRET_PARAM_RE =
  /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|auth|key|token|secret|password|passwd|sig|signature)=)(?!\[REDACTED\])[^&\s"'#<>)\]}]+/gi;

const STANDALONE_SECRET_ASSIGNMENT_RE =
  /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd)=)(?!\[REDACTED\])[^&\s,;'"#<>)\]}]+/gi;

export function redactSecrets(
  value: string,
  extraSecrets: Array<string | null | undefined> = [],
): string {
  let redacted = value;
  for (const rawSecret of extraSecrets) {
    const candidates = [rawSecret, rawSecret?.trim()].filter(
      (candidate): candidate is string =>
        typeof candidate === 'string' && candidate.length >= 4,
    );
    for (const secret of candidates) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
  }
  return redacted
    .replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED\]@)[^/\s?#]+@/gi,
      '$1[REDACTED]@',
    )
    .replace(
      /\b((?:Bearer|Basic|Digest|Token)\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b((?:Proxy-)?Authorization\s*:\s*)(?!\[REDACTED\]|(?:Bearer|Basic|Digest|Token)\s+\[REDACTED\])[^\s\r\n,"')]+(?:[ \t]+(?!(?:and|or|with|at|on|from)\b|[A-Za-z0-9_-]+\s*:)[^\s\r\n,"')]+)?/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b((?:Set-)?Cookie\s*:\s*)(?!\s*\[REDACTED\](?:$|[\r\n"'<>)\s]))[^\s\r\n"'<>)][^\r\n"'<>)]*/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b((?:X-API-Key|Api-Key|X-Auth-Token)\s*:\s*)(?!\[REDACTED\])[^\s\r\n,"')]+/gi,
      '$1[REDACTED]',
    )
    .replace(ESCAPED_JSON_SECRET_FIELD_RE, '$1[REDACTED]$2')
    .replace(JSON_SECRET_FIELD_RE, '$1[REDACTED]$2')
    .replace(PROVIDER_KEY_PREFIX_RE, '[REDACTED]')
    .replace(QUERY_SECRET_PARAM_RE, '$1[REDACTED]')
    .replace(STANDALONE_SECRET_ASSIGNMENT_RE, '$1[REDACTED]');
}
