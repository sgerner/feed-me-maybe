export const MAX_URL_REWRITE_RULE_CHARS = 1000;

export type ParsedUrlRewriteRule = {
  pattern: string;
  replacement: string;
  regex: RegExp;
  normalized: string;
};

export type UrlRewriteRuleValidationResult =
  | {
      valid: true;
      normalized: string;
      parsed: ParsedUrlRewriteRule | null;
    }
  | {
      valid: false;
      error: string;
    };

export type ParsedUrlRewriteRuleFieldResult =
  | {
      valid: true;
      urlRewriteRules: string;
      urlRewriteRulesProvided: boolean;
    }
  | {
      valid: false;
      error: string;
      field: 'url_rewrite_rules';
    };

/**
 * Unescape a double-quoted argument in Miniflux `rewrite("pattern"|"replacement")` syntax.
 * Unescapes `\"` -> `"` and `\\` -> `\`, while preserving regex escapes like `\.`, `\d`, `\/`.
 */
function parseQuotedSegment(
  input: string,
  startIndex: number,
):
  | { ok: true; value: string; nextIndex: number }
  | { ok: false; error: string } {
  if (input[startIndex] !== '"') {
    return {
      ok: false,
      error:
        'URL rewrite rule must use double quotes: rewrite("pattern"|"replacement")',
    };
  }
  let i = startIndex + 1;
  let value = '';
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\\') {
      if (i + 1 >= input.length) {
        return {
          ok: false,
          error: 'URL rewrite rule has an unterminated escape sequence',
        };
      }
      const next = input[i + 1];
      if (next === '"' || next === '\\') {
        value += next;
      } else {
        value += '\\' + next;
      }
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { ok: true, value, nextIndex: i + 1 };
    }
    value += ch;
    i += 1;
  }
  return {
    ok: false,
    error: 'URL rewrite rule has an unterminated quoted string',
  };
}

const MAX_REGEX_QUANTIFIER_BOUND = 100;
const MAX_UNBOUNDED_REPEATING_QUANTIFIERS = 4;

/**
 * Parse a quantifier starting at `index` in a regex pattern.
 * Returns `{ found, repeating, unbounded, exceedsBoundLimit, nextIndex }`.
 */
function readRegexQuantifier(
  pattern: string,
  index: number,
): {
  found: boolean;
  repeating: boolean;
  unbounded: boolean;
  exceedsBoundLimit: boolean;
  nextIndex: number;
} {
  if (index >= pattern.length) {
    return {
      found: false,
      repeating: false,
      unbounded: false,
      exceedsBoundLimit: false,
      nextIndex: index,
    };
  }
  const ch = pattern[index];
  if (ch === '*' || ch === '+') {
    let next = index + 1;
    if (pattern[next] === '?') next += 1;
    return {
      found: true,
      repeating: true,
      unbounded: true,
      exceedsBoundLimit: false,
      nextIndex: next,
    };
  }
  if (ch === '?') {
    let next = index + 1;
    if (pattern[next] === '?') next += 1;
    return {
      found: true,
      repeating: false,
      unbounded: false,
      exceedsBoundLimit: false,
      nextIndex: next,
    };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (match) {
      const min = Number(match[1]);
      const hasComma = match[0].includes(',');
      const maxStr = match[2];
      const unbounded = hasComma && (maxStr === '' || maxStr === undefined);
      const max = !hasComma ? min : unbounded ? Infinity : Number(maxStr);
      const exceedsBoundLimit =
        min > MAX_REGEX_QUANTIFIER_BOUND ||
        (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND);
      let next = index + match[0].length;
      if (pattern[next] === '?') next += 1;
      return {
        found: true,
        repeating: max > 1,
        unbounded,
        exceedsBoundLimit,
        nextIndex: next,
      };
    }
  }
  return {
    found: false,
    repeating: false,
    unbounded: false,
    exceedsBoundLimit: false,
    nextIndex: index,
  };
}

/**
 * Static zero-dependency guard against catastrophic backtracking (ReDoS) in user-supplied regexes.
 * Rejects backreferences, lookarounds, excessive `{m,n}` bounds, nested repeating quantifiers
 * (including wrapped groups like `((a+){1})+` or `((a|aa))+`), consecutive repeating wildcards,
 * and excessive sequential unbounded repeating quantifiers.
 */
export function checkRegexSafety(
  pattern: string,
): { safe: true } | { safe: false; error: string } {
  type GroupFrame = {
    hasRepeatingQuantifier: boolean;
    hasAlternation: boolean;
  };
  const groupStack: GroupFrame[] = [];
  let inCharClass = false;
  let unboundedRepeatingCount = 0;
  let prevAtomWasUnboundedWildcard = false;
  let i = 0;

  const validateQuantifier = (
    q: ReturnType<typeof readRegexQuantifier>,
  ): { safe: true } | { safe: false; error: string } => {
    if (q.exceedsBoundLimit) {
      return {
        safe: false,
        error: `URL rewrite regex quantifier bound cannot exceed ${MAX_REGEX_QUANTIFIER_BOUND}`,
      };
    }
    if (q.unbounded) {
      unboundedRepeatingCount += 1;
      if (unboundedRepeatingCount > MAX_UNBOUNDED_REPEATING_QUANTIFIERS) {
        return {
          safe: false,
          error:
            'URL rewrite regex contains too many unbounded repeating quantifiers for safety reasons',
        };
      }
    }
    return { safe: true };
  };

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === '\\') {
      if (i + 1 >= pattern.length) {
        i += 1;
        continue;
      }
      const next = pattern[i + 1];
      if (!inCharClass) {
        // Reject numeric backreferences (\1..\9) and named backreferences (\k<...>)
        if ((next >= '1' && next <= '9') || next === 'k') {
          return {
            safe: false,
            error:
              'URL rewrite regex cannot use backreferences for safety reasons',
          };
        }
      }
      i += 2;
      if (!inCharClass) {
        prevAtomWasUnboundedWildcard = false;
        const q = readRegexQuantifier(pattern, i);
        if (q.found) {
          const check = validateQuantifier(q);
          if (!check.safe) return check;
          if (q.repeating && groupStack.length > 0) {
            groupStack[groupStack.length - 1].hasRepeatingQuantifier = true;
          }
          i = q.nextIndex;
        }
      }
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        prevAtomWasUnboundedWildcard = false;
        i += 1;
        const q = readRegexQuantifier(pattern, i);
        if (q.found) {
          const check = validateQuantifier(q);
          if (!check.safe) return check;
          if (q.repeating && groupStack.length > 0) {
            groupStack[groupStack.length - 1].hasRepeatingQuantifier = true;
          }
          i = q.nextIndex;
        }
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      i += 1;
      continue;
    }

    if (ch === '(') {
      groupStack.push({
        hasRepeatingQuantifier: false,
        hasAlternation: false,
      });
      i += 1;
      // Handle group prefixes: allow (?: and (?<name>, reject lookarounds (?=, (?!, (?<=, (?<!
      if (pattern[i] === '?') {
        i += 1;
        if (pattern[i] === ':') {
          i += 1;
        } else if (pattern[i] === '=' || pattern[i] === '!') {
          return {
            safe: false,
            error:
              'URL rewrite regex cannot use lookarounds for safety reasons',
          };
        } else if (pattern[i] === '<') {
          i += 1;
          if (pattern[i] === '=' || pattern[i] === '!') {
            return {
              safe: false,
              error:
                'URL rewrite regex cannot use lookarounds for safety reasons',
            };
          }
          while (i < pattern.length && pattern[i] !== '>') {
            i += 1;
          }
          if (pattern[i] === '>') i += 1;
        }
      }
      continue;
    }

    if (ch === '|') {
      prevAtomWasUnboundedWildcard = false;
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      i += 1;
      continue;
    }

    if (ch === ')') {
      const closed = groupStack.pop();
      i += 1;
      const q = readRegexQuantifier(pattern, i);
      if (q.found) {
        const check = validateQuantifier(q);
        if (!check.safe) return check;
        if (q.repeating && closed) {
          if (closed.hasRepeatingQuantifier) {
            return {
              safe: false,
              error:
                'URL rewrite regex contains nested quantifiers that may cause excessive backtracking',
            };
          }
          if (closed.hasAlternation) {
            return {
              safe: false,
              error:
                'URL rewrite regex cannot repeat an alternation group for safety reasons',
            };
          }
        }
        if (q.repeating && groupStack.length > 0) {
          groupStack[groupStack.length - 1].hasRepeatingQuantifier = true;
        }
        i = q.nextIndex;
      }
      if (closed && groupStack.length > 0) {
        if (closed.hasRepeatingQuantifier) {
          groupStack[groupStack.length - 1].hasRepeatingQuantifier = true;
        }
        if (closed.hasAlternation) {
          groupStack[groupStack.length - 1].hasAlternation = true;
        }
      }
      continue;
    }

    const isDotWildcard = ch === '.';
    i += 1;
    const q = readRegexQuantifier(pattern, i);
    if (q.found) {
      const check = validateQuantifier(q);
      if (!check.safe) return check;
      if (isDotWildcard && q.unbounded) {
        if (prevAtomWasUnboundedWildcard) {
          return {
            safe: false,
            error:
              'URL rewrite regex cannot use consecutive repeating wildcards for safety reasons',
          };
        }
        prevAtomWasUnboundedWildcard = true;
      } else {
        prevAtomWasUnboundedWildcard = false;
      }
      if (q.repeating && groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasRepeatingQuantifier = true;
      }
      i = q.nextIndex;
    } else {
      prevAtomWasUnboundedWildcard = false;
    }
  }

  return { safe: true };
}

export function validateUrlRewriteRule(
  raw: string | null | undefined,
): UrlRewriteRuleValidationResult {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { valid: true, normalized: '', parsed: null };
  }
  if (trimmed.length > MAX_URL_REWRITE_RULE_CHARS) {
    return {
      valid: false,
      error: `URL rewrite rule must be ${MAX_URL_REWRITE_RULE_CHARS} characters or fewer`,
    };
  }
  if (/[\r\n]/.test(trimmed)) {
    return {
      valid: false,
      error:
        'URL rewrite rule must be a single line using rewrite("pattern"|"replacement")',
    };
  }

  const prefixMatch = /^rewrite\s*\(\s*/i.exec(trimmed);
  if (!prefixMatch) {
    return {
      valid: false,
      error:
        'URL rewrite rule must use syntax: rewrite("pattern"|"replacement")',
    };
  }

  let cursor = prefixMatch[0].length;
  const patternSegment = parseQuotedSegment(trimmed, cursor);
  if (!patternSegment.ok) {
    return { valid: false, error: patternSegment.error };
  }
  cursor = patternSegment.nextIndex;

  while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) {
    cursor += 1;
  }
  if (trimmed[cursor] !== '|') {
    return {
      valid: false,
      error:
        'URL rewrite rule must separate pattern and replacement with "|": rewrite("pattern"|"replacement")',
    };
  }
  cursor += 1;
  while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) {
    cursor += 1;
  }

  const replacementSegment = parseQuotedSegment(trimmed, cursor);
  if (!replacementSegment.ok) {
    return { valid: false, error: replacementSegment.error };
  }
  cursor = replacementSegment.nextIndex;

  while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) {
    cursor += 1;
  }
  if (trimmed[cursor] !== ')') {
    return {
      valid: false,
      error: 'URL rewrite rule must end with ")"',
    };
  }
  cursor += 1;
  if (cursor !== trimmed.length) {
    return {
      valid: false,
      error: 'Only a single rewrite("pattern"|"replacement") rule is supported',
    };
  }

  const pattern = patternSegment.value;
  const replacement = replacementSegment.value;
  if (!pattern) {
    return {
      valid: false,
      error: 'URL rewrite rule pattern cannot be empty',
    };
  }

  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'invalid syntax';
    return {
      valid: false,
      error: `Invalid URL rewrite regex: ${detail}`,
    };
  }

  const safety = checkRegexSafety(pattern);
  if (!safety.safe) {
    return { valid: false, error: safety.error };
  }

  return {
    valid: true,
    normalized: trimmed,
    parsed: {
      pattern,
      replacement,
      regex,
      normalized: trimmed,
    },
  };
}

export function parseUrlRewriteRuleField(
  body: Record<string, unknown>,
  defaults: { urlRewriteRules?: string } = {},
): ParsedUrlRewriteRuleFieldResult {
  const raw = body.url_rewrite_rules;
  if (raw === undefined) {
    return {
      valid: true,
      urlRewriteRules: defaults.urlRewriteRules ?? '',
      urlRewriteRulesProvided: false,
    };
  }
  if (raw !== null && typeof raw !== 'string') {
    return {
      valid: false,
      error: 'url_rewrite_rules must be a string or null',
      field: 'url_rewrite_rules',
    };
  }
  const validation = validateUrlRewriteRule(raw ?? '');
  if (!validation.valid) {
    return {
      valid: false,
      error: validation.error,
      field: 'url_rewrite_rules',
    };
  }
  return {
    valid: true,
    urlRewriteRules: validation.normalized,
    urlRewriteRulesProvided: true,
  };
}
