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

export const MAX_DIAGNOSTIC_ERROR_LENGTH = 1000;

const DEFAULT_REDACTION_LOOKAHEAD = 2048;
const MAX_EXTRA_SECRET_LOOKAHEAD = 65_536;
const MAX_AUTHORITY_EXTENSION_SCAN = 8192;
const NON_ASCII_WHITESPACE_RE = /\s/;

function isAsciiLetterCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isSchemeCharCode(code: number): boolean {
  return (
    isAsciiLetterCode(code) ||
    isAsciiDigitCode(code) ||
    code === 0x2b /* + */ ||
    code === 0x2d /* - */ ||
    code === 0x2e /* . */
  );
}

function isWordCharCode(code: number): boolean {
  return (
    isAsciiLetterCode(code) || isAsciiDigitCode(code) || code === 0x5f /* _ */
  );
}

function isWhitespaceChar(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return NON_ASCII_WHITESPACE_RE.test(value[index]);
}

function isAuthorityDelimiter(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code <= 0x7f) {
    return (
      code === 0x2f /* / */ ||
      code === 0x3f /* ? */ ||
      code === 0x23 /* # */ ||
      code === 0x20 ||
      (code >= 0x09 && code <= 0x0d)
    );
  }
  return NON_ASCII_WHITESPACE_RE.test(value[index]);
}

function findSchemeStart(value: string, colonIdx: number): number {
  let spanStart = colonIdx;
  while (spanStart > 0 && isSchemeCharCode(value.charCodeAt(spanStart - 1))) {
    spanStart--;
  }
  for (let i = spanStart; i < colonIdx; i++) {
    if (
      isAsciiLetterCode(value.charCodeAt(i)) &&
      (i === 0 || !isWordCharCode(value.charCodeAt(i - 1)))
    ) {
      return i;
    }
  }
  return -1;
}

function redactUrlUserinfo(value: string): string {
  const len = value.length;
  let searchPos = 0;
  let lastCopied = 0;
  let parts: string[] | null = null;

  while (searchPos < len) {
    const colonIdx = value.indexOf('://', searchPos);
    if (colonIdx === -1) {
      break;
    }
    const authStart = colonIdx + 3;
    if (findSchemeStart(value, colonIdx) === -1) {
      searchPos = authStart;
      continue;
    }

    let authEnd = authStart;
    let lastAt = -1;
    while (authEnd < len && !isAuthorityDelimiter(value, authEnd)) {
      if (value.charCodeAt(authEnd) === 0x40 /* @ */) {
        lastAt = authEnd;
      }
      authEnd++;
    }

    if (lastAt > authStart) {
      if (parts === null) {
        parts = [];
      }
      parts.push(value.slice(lastCopied, authStart), '[REDACTED]@');
      lastCopied = lastAt + 1;
    }

    searchPos = Math.max(authStart, authEnd - 1);
  }

  if (parts === null) {
    return value;
  }
  if (lastCopied < len) {
    parts.push(value.slice(lastCopied));
  }
  return parts.join('');
}

function collectExtraSecretCandidates(
  extraSecrets: Array<string | null | undefined>,
): string[] {
  const candidates: string[] = [];
  for (const rawSecret of extraSecrets) {
    for (const candidate of [rawSecret, rawSecret?.trim()]) {
      if (typeof candidate === 'string' && candidate.length >= 4) {
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

function redactExtraSecretCandidates(
  value: string,
  candidates: string[],
): string {
  let redacted = value;
  for (const secret of candidates) {
    redacted = redacted.split(secret).join('[REDACTED]');
  }
  return redacted;
}

function redactBuiltInSecrets(value: string): string {
  return redactUrlUserinfo(value)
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

function guardTruncatedTrailingUrlAuthority(
  bounded: string,
  fullValue: string,
  scanStart: number,
): string {
  let authStart = bounded.length;
  while (authStart > 0 && !isAuthorityDelimiter(bounded, authStart - 1)) {
    authStart--;
  }
  if (
    authStart < 3 ||
    bounded.slice(authStart - 3, authStart) !== '://' ||
    findSchemeStart(bounded, authStart - 3) === -1
  ) {
    return bounded;
  }

  const scanLimit = Math.min(
    fullValue.length,
    scanStart + MAX_AUTHORITY_EXTENSION_SCAN,
  );
  let pos = scanStart;
  let sawTrailingAt = false;
  while (pos < scanLimit && !isAuthorityDelimiter(fullValue, pos)) {
    if (fullValue.charCodeAt(pos) === 0x40 /* @ */) {
      sawTrailingAt = true;
    }
    pos++;
  }
  const unbrokenPastLimit =
    pos === scanLimit &&
    scanLimit < fullValue.length &&
    !isAuthorityDelimiter(fullValue, scanLimit);

  if (sawTrailingAt || unbrokenPastLimit) {
    return `${bounded.slice(0, authStart)}[REDACTED]@`;
  }
  return bounded;
}

export function redactSecrets(
  value: string,
  extraSecrets: Array<string | null | undefined> = [],
): string {
  const candidates = collectExtraSecretCandidates(extraSecrets);
  const redacted = redactExtraSecretCandidates(value, candidates);
  return redactBuiltInSecrets(redacted);
}

export function redactBoundedSecrets(
  value: string,
  maxLength = MAX_DIAGNOSTIC_ERROR_LENGTH,
  extraSecrets: Array<string | null | undefined> = [],
): string {
  if (maxLength <= 0 || value.length === 0) {
    return '';
  }

  const candidates = collectExtraSecretCandidates(extraSecrets);
  let maxExtraLen = 0;
  for (const secret of candidates) {
    if (secret.length > maxExtraLen) {
      maxExtraLen = secret.length;
    }
  }
  const effectiveExtraLen = Math.min(maxExtraLen, MAX_EXTRA_SECRET_LOOKAHEAD);
  const lookahead = Math.max(
    DEFAULT_REDACTION_LOOKAHEAD,
    effectiveExtraLen + 1024,
  );
  const preExtraEnd = Math.min(
    value.length,
    maxLength + lookahead + effectiveExtraLen,
  );

  if (preExtraEnd >= value.length) {
    return redactBuiltInSecrets(
      redactExtraSecretCandidates(value, candidates),
    ).slice(0, maxLength);
  }

  const extraRedacted = redactExtraSecretCandidates(
    value.slice(0, preExtraEnd),
    candidates,
  );
  const minWhitespaceCut = Math.min(extraRedacted.length, maxLength + 64);
  let wsCut = -1;
  for (let i = extraRedacted.length - 1; i >= minWhitespaceCut; i--) {
    if (isWhitespaceChar(extraRedacted, i)) {
      wsCut = i;
      break;
    }
  }

  const bounded =
    wsCut !== -1
      ? extraRedacted.slice(0, wsCut)
      : guardTruncatedTrailingUrlAuthority(extraRedacted, value, preExtraEnd);

  return redactBuiltInSecrets(bounded).slice(0, maxLength);
}
