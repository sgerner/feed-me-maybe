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
      /\b((?:Bearer|Basic|Digest|Token)\s+)[A-Za-z0-9._~+/=-]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b((?:Proxy-)?Authorization\s*:\s*)(?!\[REDACTED\]|(?:Bearer|Basic|Digest|Token)\s+\[REDACTED\])[^\s\r\n,"')]+(?:[ \t]+(?!(?:and|or|with|at|on|from)\b|[A-Za-z0-9_-]+\s*:)[^\s\r\n,"')]+)?/gi,
      '$1[REDACTED]',
    )
    .replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n"'<>)]+/gi, '$1[REDACTED]')
    .replace(
      /\b((?:X-API-Key|Api-Key|X-Auth-Token)\s*:\s*)[^\s\r\n,"')]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(
      /([?&](?:api_?key|access_?token|auth_?token|key|token|secret|password|passwd|sig|signature)=)[^&\s"')]+/gi,
      '$1[REDACTED]',
    );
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
