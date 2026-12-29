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

export const MAX_REWRITTEN_URL_LENGTH = 4096;

/**
 * Expand a Miniflux/Go-style replacement template against a regex match.
 * Supports `$$` (literal `$`), `$0`/`${0}` (whole match), and `$1`–`$99` / `${1}`–`${99}`
 * (capture groups, empty string when unmatched or out of range). JS-only specials
 * (`$&`, `` $` ``, `$'`) are emitted as literal text.
 */
function expandUrlRewriteReplacement(
  replacement: string,
  wholeMatch: string,
  captures: ReadonlyArray<string | undefined>,
): string {
  const hardExpansionCap = MAX_REWRITTEN_URL_LENGTH + 1024;
  let out = '';
  let i = 0;

  while (i < replacement.length) {
    if (out.length > hardExpansionCap) {
      break;
    }
    const ch = replacement[i];
    if (ch !== '$') {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= replacement.length) {
      out += '$';
      i += 1;
      continue;
    }
    const next = replacement[i + 1];
    if (next === '$') {
      out += '$';
      i += 2;
      continue;
    }
    if (next === '{') {
      const braced = /^\$\{(\d{1,2})\}/.exec(replacement.slice(i));
      if (braced) {
        const groupIndex = Number(braced[1]);
        out += groupIndex === 0 ? wholeMatch : (captures[groupIndex - 1] ?? '');
        i += braced[0].length;
        continue;
      }
      out += '$';
      i += 1;
      continue;
    }
    if (next >= '0' && next <= '9') {
      const numbered = /^\$(\d{1,2})/.exec(replacement.slice(i));
      if (numbered) {
        const groupIndex = Number(numbered[1]);
        out += groupIndex === 0 ? wholeMatch : (captures[groupIndex - 1] ?? '');
        i += numbered[0].length;
        continue;
      }
    }
    // Treat JS-only specials ($&, $`, $', etc.) and unrecognized $ tokens literally.
    out += '$';
    i += 1;
  }

  return out;
}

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

  const candidate = trimmedUrl
    .replace(regex, (wholeMatch, ...rest: unknown[]) => {
      const hasNamedGroups =
        rest.length >= 3 &&
        typeof rest[rest.length - 1] === 'object' &&
        rest[rest.length - 1] !== null;
      const captures = (
        hasNamedGroups ? rest.slice(0, -3) : rest.slice(0, -2)
      ) as Array<string | undefined>;
      return expandUrlRewriteReplacement(replacement, wholeMatch, captures);
    })
    .trim();
  if (!candidate) {
    return {
      ok: false,
      error: 'Rewritten URL is empty',
      code: 'invalid_url',
      ssrfBlocked: false,
    };
  }
  if (candidate.length > MAX_REWRITTEN_URL_LENGTH) {
    return {
      ok: false,
      error: 'Rewritten URL exceeds maximum length',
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
