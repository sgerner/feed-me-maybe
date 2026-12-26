export interface TimestampMatch {
  text: string;
  seconds: number;
  start: number;
  end: number;
}

const TIMESTAMP_PATTERN =
  /(?<![:\dA-Za-z_])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?![:\dA-Za-z_])/g;

// Clock times ("3:30 pm", "10:00-11:00 EST") and Bible references ("John 3:16").
const CLOCK_SUFFIX =
  /^(?:\s*[-–—]\s*\d{1,2}:\d{2})?\s*(?:[ap]\.m\.|[AaPp][Mm](?![A-Za-z])|(?:[ECMP][SD]?T|GMT|UTC|BST|CET)(?![A-Za-z]))/;
const BIBLE_BOOK_PREFIX =
  /\b(?:Genesis|Exodus|Leviticus|Deuteronomy|Psalms?|Proverbs|Isaiah|Jeremiah|Ezekiel|Matthew|Mark|Luke|John|Acts|Romans|Corinthians|Galatians|Ephesians|Philippians|Colossians|Thessalonians|Hebrews|Revelation)\s+$/;
const MAX_TIMESTAMP_LINKS = 500;
const SEEK_SELECTOR = '[data-audio-seek-seconds]';

const EXCLUDED_ANCESTOR_TAGS = new Set([
  'A',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'BUTTON',
  'SCRIPT',
  'STYLE',
  'TEXTAREA',
  'SVG',
]);

export function parseTimestampSeconds(
  text: string,
  maxDurationSeconds?: number | null,
): number | null {
  const trimmed = text.trim();
  const match = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const hoursStr = match[1];
  const minutesStr = match[2];
  const secondsStr = match[3];

  if (hoursStr !== undefined && minutesStr.length !== 2) {
    return null;
  }

  const hours = hoursStr !== undefined ? Number(hoursStr) : 0;
  const minutes = Number(minutesStr);
  const seconds = Number(secondsStr);

  if (
    !Number.isSafeInteger(hours) ||
    !Number.isSafeInteger(minutes) ||
    !Number.isSafeInteger(seconds) ||
    hours < 0 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return null;
  }

  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  if (
    typeof maxDurationSeconds === 'number' &&
    Number.isFinite(maxDurationSeconds) &&
    maxDurationSeconds > 0 &&
    totalSeconds > maxDurationSeconds
  ) {
    return null;
  }

  return totalSeconds;
}

export function findTimestampMatches(
  text: string,
  maxDurationSeconds?: number | null,
): TimestampMatch[] {
  if (!text || !text.includes(':')) return [];

  const matches: TimestampMatch[] = [];
  TIMESTAMP_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TIMESTAMP_PATTERN.exec(text)) !== null) {
    const raw = match[0];
    const seconds = parseTimestampSeconds(raw, maxDurationSeconds);
    if (seconds === null) continue;
    if (
      CLOCK_SUFFIX.test(text.slice(match.index + raw.length)) ||
      BIBLE_BOOK_PREFIX.test(
        text.slice(Math.max(0, match.index - 20), match.index),
      )
    ) {
      continue;
    }
    matches.push({
      text: raw,
      seconds,
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return matches;
}

export function clearAudioTimestampLinks(
  container: ParentNode | null | undefined,
): void {
  if (!container) return;
  const parents = new Set<Node>();
  for (const link of Array.from(container.querySelectorAll(SEEK_SELECTOR))) {
    const parent = link.parentNode;
    const ownerDoc = link.ownerDocument;
    if (!parent || !ownerDoc) continue;
    parent.replaceChild(ownerDoc.createTextNode(link.textContent ?? ''), link);
    parents.add(parent);
  }
  for (const parent of parents) {
    parent.normalize?.();
  }
}

function shouldSkipElement(el: Element): boolean {
  if (EXCLUDED_ANCESTOR_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }
  if (
    el.hasAttribute('data-article-diff-body') ||
    el.getAttribute('role') === 'button' ||
    el.getAttribute('role') === 'link'
  ) {
    return true;
  }
  return false;
}

export function linkifyAudioTimestamps(
  container: HTMLElement | null | undefined,
  options: { maxDurationSeconds?: number | null } = {},
): number {
  if (!container) return 0;
  const ownerDoc = container.ownerDocument;
  if (!ownerDoc) return 0;

  let linkedCount = 0;

  const walk = (node: Node): void => {
    if (node.nodeType === 1) {
      if (shouldSkipElement(node as Element)) {
        return;
      }
      const children = Array.from(node.childNodes);
      for (const child of children) {
        walk(child);
      }
      return;
    }

    if (node.nodeType !== 3) return;
    const text = node.nodeValue ?? '';
    if (linkedCount >= MAX_TIMESTAMP_LINKS) return;
    const matches = findTimestampMatches(
      text,
      options.maxDurationSeconds,
    ).slice(0, MAX_TIMESTAMP_LINKS - linkedCount);
    if (matches.length === 0) return;

    const parent = node.parentNode;
    if (!parent) return;

    const fragment = ownerDoc.createDocumentFragment();
    let cursor = 0;
    for (const item of matches) {
      if (item.start > cursor) {
        fragment.appendChild(
          ownerDoc.createTextNode(text.slice(cursor, item.start)),
        );
      }
      // Not a <button>: read-aloud, search marks and highlights skip buttons, which
      // would drop the timestamp text from all three.
      const link = ownerDoc.createElement('span');
      link.setAttribute('role', 'button');
      link.setAttribute('tabindex', '0');
      link.setAttribute('class', 'reader-timestamp-button');
      link.setAttribute('data-audio-seek-seconds', String(item.seconds));
      link.setAttribute('aria-label', `Jump to ${item.text}`);
      link.textContent = item.text;
      fragment.appendChild(link);
      linkedCount += 1;
      cursor = item.end;
    }
    if (cursor < text.length) {
      fragment.appendChild(ownerDoc.createTextNode(text.slice(cursor)));
    }

    parent.replaceChild(fragment, node);
  };

  walk(container);
  return linkedCount;
}
