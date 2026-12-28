import { describe, expect, it } from 'vitest';
import {
  applyUrlRewriteRule,
  checkRegexSafety,
  MAX_URL_REWRITE_RULE_CHARS,
  parseUrlRewriteRuleField,
  validateUrlRewriteRule,
} from './url-rewrite.ts';

describe('url-rewrite', () => {
  describe('validateUrlRewriteRule', () => {
    it('accepts empty or whitespace-only rules as cleared', () => {
      expect(validateUrlRewriteRule('')).toEqual({
        valid: true,
        normalized: '',
        parsed: null,
      });
      expect(validateUrlRewriteRule('   ')).toEqual({
        valid: true,
        normalized: '',
        parsed: null,
      });
      expect(validateUrlRewriteRule(null)).toEqual({
        valid: true,
        normalized: '',
        parsed: null,
      });
    });

    it('accepts valid Miniflux rewrite rules with escaped quotes and regex escapes', () => {
      const rule =
        'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")';
      const result = validateUrlRewriteRule(`  ${rule}  `);
      expect(result.valid).toBe(true);
      if (result.valid) {
        expect(result.normalized).toBe(rule);
        expect(result.parsed?.pattern).toBe('^https://www\\.npr\\.org/(.+)$');
        expect(result.parsed?.replacement).toBe('https://text.npr.org/$1');
      }

      const singleSlash = validateUrlRewriteRule(
        'rewrite("^https://www\\.npr\\.org/(.+)$"|"https://text.npr.org/$1")',
      );
      expect(singleSlash.valid).toBe(true);

      const safeAlternationOptional = validateUrlRewriteRule(
        'rewrite("^https?://(www\\.|m\\.)?example\\.com/(.+)$"|"https://example.com/$2")',
      );
      expect(safeAlternationOptional.valid).toBe(true);
    });

    it('rejects malformed syntax, multi-line rules, and overlong rules', () => {
      expect(validateUrlRewriteRule('https://text.npr.org/$1').valid).toBe(
        false,
      );
      expect(validateUrlRewriteRule('rewrite("a")').valid).toBe(false);
      expect(validateUrlRewriteRule('rewrite(""|"https://a.com")').valid).toBe(
        false,
      );
      expect(
        validateUrlRewriteRule('rewrite("a"|"b") rewrite("c"|"d")').valid,
      ).toBe(false);
      expect(validateUrlRewriteRule('rewrite("a"|\n"b")').valid).toBe(false);
      expect(validateUrlRewriteRule('rewrite("[unclosed"|"b")').valid).toBe(
        false,
      );

      const overlong = `rewrite("${'a'.repeat(MAX_URL_REWRITE_RULE_CHARS)}"|"b")`;
      const overlongResult = validateUrlRewriteRule(overlong);
      expect(overlongResult.valid).toBe(false);
      if (!overlongResult.valid) {
        expect(overlongResult.error).toContain(
          String(MAX_URL_REWRITE_RULE_CHARS),
        );
      }
    });

    it('rejects ReDoS-prone nested quantifiers, repeated alternations, and backreferences', () => {
      expect(checkRegexSafety('(a+)+').safe).toBe(false);
      expect(checkRegexSafety('([a-z]+)*').safe).toBe(false);
      expect(checkRegexSafety('(.*a){2,}').safe).toBe(false);
      expect(checkRegexSafety('(a|aa)+').safe).toBe(false);
      expect(checkRegexSafety('(\\w+)\\1').safe).toBe(false);

      expect(
        validateUrlRewriteRule('rewrite("(a+)+$"|"https://a.com")').valid,
      ).toBe(false);
      expect(
        validateUrlRewriteRule('rewrite("(a|aa)+"|"https://a.com")').valid,
      ).toBe(false);
    });
  });

  describe('parseUrlRewriteRuleField', () => {
    it('falls back to default when omitted and rejects non-string types', () => {
      expect(
        parseUrlRewriteRuleField(
          {},
          { urlRewriteRules: 'rewrite("(.+)"|"$1?seite=all")' },
        ),
      ).toEqual({
        valid: true,
        urlRewriteRules: 'rewrite("(.+)"|"$1?seite=all")',
        urlRewriteRulesProvided: false,
      });

      const nonString = parseUrlRewriteRuleField({ url_rewrite_rules: 42 });
      expect(nonString.valid).toBe(false);
      if (!nonString.valid) {
        expect(nonString.field).toBe('url_rewrite_rules');
      }
    });
  });

  describe('applyUrlRewriteRule', () => {
    it('rewrites matching URLs with capture groups', () => {
      const npr = applyUrlRewriteRule(
        'https://www.npr.org/2026/12/28/story-slug',
        'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")',
      );
      expect(npr).toEqual({
        ok: true,
        url: 'https://text.npr.org/2026/12/28/story-slug',
        rewritten: true,
      });

      const heise = applyUrlRewriteRule(
        'https://www.heise.de/news/article-123.html',
        'rewrite("(.+)"|"$1?seite=all")',
      );
      expect(heise).toEqual({
        ok: true,
        url: 'https://www.heise.de/news/article-123.html?seite=all',
        rewritten: true,
      });
    });

    it('returns the original URL unchanged when the rule does not match or is empty', () => {
      const nonMatch = applyUrlRewriteRule(
        'https://other.example.com/post',
        'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")',
      );
      expect(nonMatch).toEqual({
        ok: true,
        url: 'https://other.example.com/post',
        rewritten: false,
      });

      const emptyRule = applyUrlRewriteRule(
        'https://other.example.com/post',
        '',
      );
      expect(emptyRule).toEqual({
        ok: true,
        url: 'https://other.example.com/post',
        rewritten: false,
      });
    });

    it('supports empty replacement to strip tracking query parameters', () => {
      const stripped = applyUrlRewriteRule(
        'https://example.com/article?utm_source=rss',
        'rewrite("\\?utm_source=.*$"|"")',
      );
      expect(stripped).toEqual({
        ok: true,
        url: 'https://example.com/article',
        rewritten: true,
      });
    });

    it('rejects non-HTTP schemes, embedded credentials, and private-network SSRF targets', () => {
      const jsScheme = applyUrlRewriteRule(
        'https://example.com/post',
        'rewrite("^https://example\\\\.com/(.+)$"|"javascript:alert($1)")',
      );
      expect(jsScheme.ok).toBe(false);
      if (!jsScheme.ok) {
        expect(jsScheme.code).toBe('invalid_url');
        expect(jsScheme.ssrfBlocked).toBe(false);
      }

      const fileScheme = applyUrlRewriteRule(
        'https://example.com/post',
        'rewrite("^https://example\\\\.com/(.+)$"|"file:///etc/passwd")',
      );
      expect(fileScheme.ok).toBe(false);

      const creds = applyUrlRewriteRule(
        'https://example.com/post',
        'rewrite("^https://example\\\\.com/(.+)$"|"https://user:pass@example.com/$1")',
      );
      expect(creds.ok).toBe(false);

      const loopback = applyUrlRewriteRule(
        'https://example.com/post',
        'rewrite("^https://example\\\\.com/(.+)$"|"http://127.0.0.1/$1")',
      );
      expect(loopback.ok).toBe(false);
      if (!loopback.ok) {
        expect(loopback.code).toBe('private_network');
        expect(loopback.ssrfBlocked).toBe(true);
      }

      const metadata = applyUrlRewriteRule(
        'https://example.com/post',
        'rewrite("^https://example\\\\.com/(.+)$"|"http://169.254.169.254/latest/meta-data")',
      );
      expect(metadata.ok).toBe(false);
      if (!metadata.ok) {
        expect(metadata.code).toBe('private_network');
        expect(metadata.ssrfBlocked).toBe(true);
      }

      const localhost = applyUrlRewriteRule(
        'https://example.com/post',
        'rewrite("^https://example\\\\.com/(.+)$"|"http://localhost:3000/$1")',
      );
      expect(localhost.ok).toBe(false);
      if (!localhost.ok) {
        expect(localhost.ssrfBlocked).toBe(true);
      }
    });
  });
});
