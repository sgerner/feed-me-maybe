import { SafeFetchError, validatePublicUrl } from '#lib/server/network.ts';
import {
  MAX_URL_REWRITE_RULE_CHARS,
  checkRegexSafety,
  parseUrlRewriteRuleField,
  validateUrlRewriteRule,
  type ParsedUrlRewriteRule,
  type ParsedUrlRewriteRuleFieldResult,
  type UrlRewriteRuleValidationResult,
} from '#lib/url-rewrite.ts';

export {
  MAX_URL_REWRITE_RULE_CHARS,
  checkRegexSafety,
  parseUrlRewriteRuleField,
  validateUrlRewriteRule,
  type ParsedUrlRewriteRule,
  type ParsedUrlRewriteRuleFieldResult,
  type UrlRewriteRuleValidationResult,
};

export type ApplyUrlRewriteResult =
  | {
      ok: true;
      url: string;
      rewritten: boolean;
    }
  | {
      ok: false;
      error: string;
      code: 'invalid_rule' | 'invalid_url' | 'private_network';
      ssrfBlocked: boolean;
    };

export function applyUrlRewriteRule(
  url: string,
  rule: string | null | undefined,
): ApplyUrlRewriteResult {
  const trimmedUrl = (url ?? '').trim();
  if (!trimmedUrl) {
    return {
      ok: false,
      error: 'Article has no publisher URL',
      code: 'invalid_url',
      ssrfBlocked: false,
    };
  }

  const trimmedRule = (rule ?? '').trim();
  if (!trimmedRule) {
    return { ok: true, url: trimmedUrl, rewritten: false };
  }

  const validation = validateUrlRewriteRule(trimmedRule);
  if (!validation.valid || !validation.parsed) {
    return {
      ok: false,
      error: validation.valid ? 'Invalid URL rewrite rule' : validation.error,
      code: 'invalid_rule',
      ssrfBlocked: false,
    };
  }

  const { regex, replacement } = validation.parsed;
  if (!regex.test(trimmedUrl)) {
    return { ok: true, url: trimmedUrl, rewritten: false };
  }

  const candidate = trimmedUrl.replace(regex, replacement).trim();
  if (!candidate) {
    return {
      ok: false,
      error: 'Rewritten URL is empty',
      code: 'invalid_url',
      ssrfBlocked: false,
    };
  }

  let validated: URL;
  try {
    validated = validatePublicUrl(candidate);
  } catch (error) {
    if (error instanceof SafeFetchError) {
      const isPrivate = error.code === 'private_network';
      return {
        ok: false,
        error: isPrivate
          ? `Rewritten URL blocked: ${error.message}`
          : `Rewritten URL is invalid: ${error.message}`,
        code: isPrivate ? 'private_network' : 'invalid_url',
        ssrfBlocked: isPrivate,
      };
    }
    return {
      ok: false,
      error: 'Rewritten URL is invalid',
      code: 'invalid_url',
      ssrfBlocked: false,
    };
  }

  return {
    ok: true,
    url: validated.href,
    rewritten: validated.href !== trimmedUrl,
  };
}
