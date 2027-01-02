/**
 * Bot-challenge detection shared by feed discovery and publisher archiving, with the linear tag
 * scanning it needs. Input is untrusted, so every pass must stay linear.
 */
import {
  decodeHtmlEntities,
  findTagEnd,
  isHtmlOpenTagDelimiter,
  isHtmlWhitespace,
  stripHtmlComments,
  toAsciiLowerCase,
} from '#lib/utils/format.ts';

const MAX_CHALLENGE_VISIBLE_TEXT_LENGTH = 1500;
const STRUCTURAL_CHALLENGE_MARKERS = [
  'cf-browser-verification',
  'cf-challenge-running',
  'cf-im-under-attack',
  '__cf_chl_jschl_tk__',
  'cdn-cgi/challenge-platform',
  'challenge-form',
] as const;

const HIGH_CONFIDENCE_CHALLENGE_TITLE_PREFIXES = [
  'just a moment',
  'attention required',
  'one more step',
  'checking your browser',
  'ddos-guard',
] as const;

const SECONDARY_CHALLENGE_TITLE_PREFIXES = [
  'security check',
  'access denied',
  'please wait',
] as const;

const CHALLENGE_PROSE_INDICATORS = [
  'checking your browser',
  'enable javascript and cookies to continue',
  'verify you are a human',
  'please complete the security check',
  'checking if the site connection is secure',
  'ddos protection by cloudflare',
  'why do i have to complete a captcha',
  'performing security verification',
] as const;

const CHALLENGE_TITLE_BODY_CUES = [
  'just a moment',
  'security check',
  'verify',
  'captcha',
  'robot',
  'javascript',
  'cookies',
  'cloudflare',
  'browser',
  'human',
  'challenge',
  'ray id',
  'please wait',
] as const;

const CHALLENGE_STUB_EXACT_TEXTS = [
  'just a moment',
  'just a moment...',
  'attention required',
] as const;

const HIDDEN_ELEMENT_TAG_NAMES = ['script', 'style', 'noscript'] as const;

export function stripHiddenHtmlElements(
  html: string,
  lowerHtml: string,
): string {
  let cursor = 0;
  let searchFrom = 0;
  let parts: string[] | null = null;

  while (searchFrom < lowerHtml.length) {
    const openIndex = lowerHtml.indexOf('<', searchFrom);
    if (openIndex === -1) break;

    let matchedTag: (typeof HIDDEN_ELEMENT_TAG_NAMES)[number] | null = null;
    for (const tagName of HIDDEN_ELEMENT_TAG_NAMES) {
      const afterName = openIndex + 1 + tagName.length;
      if (
        lowerHtml.startsWith(tagName, openIndex + 1) &&
        isHtmlOpenTagDelimiter(lowerHtml[afterName])
      ) {
        matchedTag = tagName;
        break;
      }
    }

    if (!matchedTag) {
      searchFrom = openIndex + 1;
      continue;
    }

    parts ??= [];
    if (openIndex > cursor) {
      parts.push(html.slice(cursor, openIndex));
    }

    const openTagEnd = findTagEnd(
      lowerHtml,
      openIndex + 1 + matchedTag.length,
      {
        recoverUnclosedQuotes: true,
      },
    );
    if (openTagEnd === -1) {
      cursor = html.length;
      break;
    }

    const closeTag = findNextCloseTag(lowerHtml, matchedTag, openTagEnd + 1);
    if (!closeTag) {
      cursor = html.length;
      break;
    }

    cursor = closeTag.end;
    searchFrom = closeTag.end;
  }

  if (!parts) return html;
  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join(' ');
}

export function matchesChallengeTitlePrefix(
  normalizedTitle: string,
  prefixes: readonly string[],
): boolean {
  if (!normalizedTitle) return false;
  for (const prefix of prefixes) {
    if (normalizedTitle === prefix || normalizedTitle.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function hasShortChallengeProse(normalizedText: string): boolean {
  for (const stub of CHALLENGE_STUB_EXACT_TEXTS) {
    if (normalizedText === stub) {
      return true;
    }
  }

  for (const indicator of CHALLENGE_PROSE_INDICATORS) {
    if (normalizedText.includes(indicator)) {
      return true;
    }
  }

  if (
    normalizedText.includes('one more step') &&
    (normalizedText.includes('security check') ||
      normalizedText.includes('captcha') ||
      normalizedText.includes('human'))
  ) {
    return true;
  }

  if (
    normalizedText.includes('attention required') &&
    (normalizedText.includes('cloudflare') ||
      normalizedText.includes('security check') ||
      normalizedText.includes('captcha'))
  ) {
    return true;
  }

  return false;
}

export function hasChallengeResponseHeader(headers: Headers): boolean {
  const cfMitigated = headers.get('cf-mitigated');
  if (!cfMitigated) return false;
  return cfMitigated
    .split(',')
    .some((token) => token.trim().toLowerCase() === 'challenge');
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

export function findNextOpenTag(
  lowerHtml: string,
  tagName: string,
  fromIndex: number,
): { start: number; end: number } | null {
  const prefix = `<${tagName}`;
  let searchIndex = fromIndex;

  while (searchIndex < lowerHtml.length) {
    const start = lowerHtml.indexOf(prefix, searchIndex);
    if (start === -1) return null;

    const afterName = start + prefix.length;
    if (!isHtmlOpenTagDelimiter(lowerHtml[afterName])) {
      searchIndex = afterName;
      continue;
    }

    const closeAngle = findTagEnd(lowerHtml, afterName, {
      recoverUnclosedQuotes: true,
    });
    if (closeAngle === -1) return null;

    return { start, end: closeAngle + 1 };
  }

  return null;
}

export function findNextCloseTag(
  lowerHtml: string,
  tagName: string,
  fromIndex: number,
): { start: number; end: number } | null {
  const prefix = `</${tagName}`;
  let searchIndex = fromIndex;

  while (searchIndex < lowerHtml.length) {
    const start = lowerHtml.indexOf(prefix, searchIndex);
    if (start === -1) return null;

    let cursor = start + prefix.length;
    while (cursor < lowerHtml.length && isHtmlWhitespace(lowerHtml[cursor])) {
      cursor++;
    }

    if (cursor >= lowerHtml.length) return null;
    if (lowerHtml[cursor] === '>') {
      return { start, end: cursor + 1 };
    }

    searchIndex = cursor;
  }

  return null;
}

export function findFirstClosedTagInnerRange(
  lowerHtml: string,
  tagName: string,
): { start: number; end: number } | null {
  const openTag = findNextOpenTag(lowerHtml, tagName, 0);
  if (!openTag) return null;

  const closeTag = findNextCloseTag(lowerHtml, tagName, openTag.end);
  if (!closeTag) return null;

  return { start: openTag.end, end: closeTag.start };
}

export function isBotChallengeHtml(html: string): boolean {
  const withoutComments = stripHtmlComments(html);
  const lowerWithoutComments = toAsciiLowerCase(withoutComments);

  const titleRange = findFirstClosedTagInnerRange(
    lowerWithoutComments,
    'title',
  );
  const normalizedTitle =
    titleRange && titleRange.end > titleRange.start
      ? decodeHtmlEntities(
          stripTags(withoutComments.slice(titleRange.start, titleRange.end)),
        )
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase()
      : '';

  const hasHighConfidenceTitle = matchesChallengeTitlePrefix(
    normalizedTitle,
    HIGH_CONFIDENCE_CHALLENGE_TITLE_PREFIXES,
  );
  const hasSecondaryChallengeTitle = matchesChallengeTitlePrefix(
    normalizedTitle,
    SECONDARY_CHALLENGE_TITLE_PREFIXES,
  );
  const hasChallengeTitle =
    hasHighConfidenceTitle || hasSecondaryChallengeTitle;

  const visibleHtml = stripHiddenHtmlElements(
    withoutComments,
    lowerWithoutComments,
  );
  const visibleText = decodeHtmlEntities(stripTags(visibleHtml))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const isShortPage = visibleText.length <= MAX_CHALLENGE_VISIBLE_TEXT_LENGTH;

  if (isShortPage || hasChallengeTitle) {
    for (const marker of STRUCTURAL_CHALLENGE_MARKERS) {
      if (lowerWithoutComments.includes(marker)) {
        return true;
      }
    }
  }

  if (!isShortPage) {
    return false;
  }

  if (hasShortChallengeProse(visibleText)) {
    return true;
  }

  if (hasChallengeTitle) {
    if (hasHighConfidenceTitle && visibleText.length === 0) {
      return true;
    }
    for (const cue of CHALLENGE_TITLE_BODY_CUES) {
      if (visibleText.includes(cue)) {
        return true;
      }
    }
  }

  return false;
}
