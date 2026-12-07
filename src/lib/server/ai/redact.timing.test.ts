import { describe, expect, it } from 'vitest';
import { redactSecrets, sanitizeOutboundUrl } from './redact.js';

describe('linear-time redaction and URL sanitization bounds', () => {
  it('processes adversarial 500-char and 1000-char error and URL strings without backtracking delays', () => {
    const buildAdversarialError = (length: number): string => {
      const prefix =
        'https://' +
        'a'.repeat(80) +
        ' Authorization: ' +
        'b'.repeat(80) +
        ' {"api_key":"' +
        '\\a'.repeat(60) +
        ' ?auth=';
      return (prefix + 'x'.repeat(length)).slice(0, length);
    };

    const error500 = buildAdversarialError(500);
    const error1000 = buildAdversarialError(1000);
    const url500 = `https://feeds.example.com/${'segment-'.repeat(70)}`.slice(
      0,
      500,
    );
    const url1000 =
      `feed://https://feeds.example.com/${'segment-'.repeat(140)}?auth=${'t'.repeat(200)}`.slice(
        0,
        1000,
      );

    // Warm up JIT
    redactSecrets(error500);
    sanitizeOutboundUrl(url500);

    const startNs = process.hrtime.bigint();
    for (let i = 0; i < 100; i += 1) {
      redactSecrets(error500);
      redactSecrets(error1000);
      sanitizeOutboundUrl(url500);
      sanitizeOutboundUrl(url1000);
    }
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    expect(error500).toHaveLength(500);
    expect(error1000).toHaveLength(1000);
    expect(elapsedMs).toBeLessThan(250);
  });
});
