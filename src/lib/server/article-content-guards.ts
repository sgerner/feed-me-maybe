import {
  findTagEnd,
  parseOpeningTagAttributes,
  skipHtmlProlog,
} from '#lib/utils/format.ts';

const MAX_ROOT_HTML_TAG_LENGTH = 4096;

function matchesBackgroundColorValue(
  rawValue: string,
  normalizedExpected: string,
): boolean {
  const value = rawValue.trim().toLowerCase();
  if (!value.startsWith(normalizedExpected)) {
    return false;
  }
  const remainder = value.slice(normalizedExpected.length).trim();
  if (!remainder) {
    return true;
  }
  return remainder.startsWith('!') && remainder.slice(1).trim() === 'important';
}

function styleHasBackgroundColor(
  styleValue: string,
  expectedColor: string,
): boolean {
  const normalizedExpected = expectedColor.trim().toLowerCase();
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let declStart = 0;

  for (let i = 0; i <= styleValue.length; i++) {
    const ch = i < styleValue.length ? styleValue[i] : ';';
    if (i < styleValue.length) {
      if (ch === '\\' && i + 1 < styleValue.length) {
        i++;
        continue;
      }
      if (quote) {
        if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        continue;
      }
      if (ch === ')' && parenDepth > 0) {
        parenDepth--;
        continue;
      }
    }

    if (ch === ';' && !quote && parenDepth === 0) {
      const declaration = styleValue.slice(declStart, i);
      declStart = i + 1;
      const colonIndex = declaration.indexOf(':');
      if (colonIndex === -1) {
        continue;
      }
      const prop = declaration.slice(0, colonIndex).trim().toLowerCase();
      if (prop !== 'background-color') {
        continue;
      }
      if (
        matchesBackgroundColorValue(
          declaration.slice(colonIndex + 1),
          normalizedExpected,
        )
      ) {
        return true;
      }
    }
  }

  return false;
}

export function hasRootHtmlBackgroundColor(
  html: string,
  expectedColor: string,
): boolean {
  const tagStart = skipHtmlProlog(html);
  if (
    tagStart === -1 ||
    !/^<html(?=[\s/>])/i.test(html.slice(tagStart, tagStart + 6))
  ) {
    return false;
  }

  const tagSlice = html.slice(tagStart, tagStart + MAX_ROOT_HTML_TAG_LENGTH);
  const tagEnd = findTagEnd(tagSlice, 5);
  if (tagEnd === -1 || tagEnd <= 5) {
    return false;
  }

  const attrs = parseOpeningTagAttributes(tagSlice.slice(5, tagEnd));
  return attrs.style !== undefined
    ? styleHasBackgroundColor(attrs.style, expectedColor)
    : false;
}

const CHALLENGE_INDICATOR_RE =
  /one more step|security check|please complete|cf-browser-verification|challenge-form|turnstile|checking your browser|cf-challenge-running|cf-im-under-attack|__cf_chl_jschl_tk__|cdn-cgi\/challenge-platform|cf-turnstile|just a moment|attention required|enable javascript and cookies to continue|ddos protection|ray id|cloudflare|verify you are a human|i'm not a robot|recaptcha/i;

export function isCloudflareChallenge(html: string): boolean {
  // Actual archive snapshots have <html style="background-color:#EEEEEE">
  // Challenge pages have plain <html> with challenge text
  if (hasRootHtmlBackgroundColor(html, '#EEEEEE')) {
    return false;
  }

  return CHALLENGE_INDICATOR_RE.test(html);
}

export function stripTags(value: string): string {
  let openIndex = value.indexOf('<');
  if (openIndex === -1) {
    return value;
  }

  let cursor = 0;
  const parts: string[] = [];
  while (openIndex !== -1) {
    const closeIndex = findTagEnd(value, openIndex + 1, {
      recoverUnclosedQuotes: true,
    });
    if (closeIndex === -1) {
      break;
    }
    if (openIndex > cursor) {
      parts.push(value.slice(cursor, openIndex));
    }
    parts.push(' ');
    cursor = closeIndex + 1;
    openIndex = value.indexOf('<', cursor);
  }

  if (cursor === 0) {
    return value;
  }
  if (cursor < value.length) {
    parts.push(value.slice(cursor));
  }
  return parts.join('');
}

export function isGarbageContent(content: string): boolean {
  if (isCloudflareChallenge(content)) return true;
  const text = stripTags(content).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text) return true;
  const garbageIndicators = [
    'google search',
    'google webcache',
    'was not found on this server',
    '404 not found',
    'page not found',
    'cache miss',
    'access denied',
    '403 forbidden',
    'enable javascript and cookies to continue',
    'please enable cookies',
    'target url returned error',
    'warning: target url returned error',
  ];
  for (const indicator of garbageIndicators) {
    if (
      text === indicator ||
      (text.length < 600 &&
        (text.startsWith(indicator + ' ') || text.includes(indicator)))
    ) {
      return true;
    }
  }
  return false;
}
