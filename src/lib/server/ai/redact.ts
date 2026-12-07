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
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]+@/gi, '$1[REDACTED]@')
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
