export interface TimestampMatch {
  text: string;
  seconds: number;
  start: number;
  end: number;
}

const TIMESTAMP_PATTERN =
  /(?<![:\dA-Za-z_])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?![:\dA-Za-z_])/g;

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
  const buttons = Array.from(
    container.querySelectorAll('button[data-audio-seek-seconds]'),
  );
  for (const button of buttons) {
    const parent = button.parentNode;
    if (!parent) continue;
    const ownerDoc = button.ownerDocument;
    if (!ownerDoc) continue;
    parent.replaceChild(
      ownerDoc.createTextNode(button.textContent ?? ''),
      button,
    );
    if (typeof parent.normalize === 'function') {
      parent.normalize();
    }
  }
}

function shouldSkipElement(el: Element): boolean {
  if (EXCLUDED_ANCESTOR_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }
  if (el.hasAttribute('data-article-diff-body')) {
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
    const matches = findTimestampMatches(text, options.maxDurationSeconds);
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
      const button = ownerDoc.createElement('button');
      button.setAttribute('type', 'button');
      button.setAttribute('class', 'reader-timestamp-button');
      button.setAttribute('data-audio-seek-seconds', String(item.seconds));
      button.setAttribute('aria-label', `Jump to ${item.text}`);
      button.textContent = item.text;
      fragment.appendChild(button);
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
