import { sanitizeHtml } from '#lib/utils/format.ts';
import { normalizeBcp47Tag } from '#lib/utils/language.ts';

export interface ParsedMicroformatsItem {
  guid?: string;
  url?: string;
  title?: string;
  author?: string;
  summary?: string;
  content?: string;
  imageUrl?: string;
  categories: string[];
  published?: string;
  updated?: string;
  publishedAt?: Date;
}

export interface ParsedMicroformatsFeed {
  title?: string;
  description?: string;
  link?: string;
  imageUrl?: string;
  language?: string;
  isImplied: boolean;
  items: ParsedMicroformatsItem[];
}

const KNOWN_MF2_ROOT_CLASSES = new Set([
  'h-adr',
  'h-card',
  'h-cite',
  'h-entry',
  'h-event',
  'h-feed',
  'h-geo',
  'h-item',
  'h-listing',
  'h-measure',
  'h-product',
  'h-recipe',
  'h-resume',
  'h-review',
  'h-review-aggregate',
]);
const MAX_AUTHOR_LENGTH = 512;
const MAX_CATEGORIES = 20;

function getClassTokens(element: Element): string[] {
  const raw = element.getAttribute('class');
  if (!raw) return [];
  return raw.trim().split(/\s+/).filter(Boolean);
}

function hasClass(element: Element, className: string): boolean {
  return getClassTokens(element).includes(className);
}

function isMicroformatRoot(element: Element): boolean {
  return getClassTokens(element).some((token) =>
    KNOWN_MF2_ROOT_CLASSES.has(token),
  );
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function safeHttpUrl(
  value: string | null | undefined,
  baseUrl: string,
): string {
  if (!value || !value.trim()) return '';
  try {
    const parsed = new URL(value.trim(), baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Returns true if `el` is owned directly by `root` — i.e., there is no
 * intervening ancestor element between `el` and `root` that is itself a
 * Microformats2 `h-*` root.
 *
 * Note that `el` itself may be a compound `p-author h-card` (which is a
 * property of `root`), so we only check strict ancestors between `el` and
 * `root`.
 */
function isOwnedByRoot(el: Element, root: Element): boolean {
  let current = el.parentElement;
  while (current && current !== root) {
    if (isMicroformatRoot(current)) {
      return false;
    }
    current = current.parentElement;
  }
  return current === root;
}

function findOwnedElements(root: Element, className: string): Element[] {
  const matches: Element[] = [];
  for (const el of Array.from(root.querySelectorAll(`.${className}`))) {
    if (isOwnedByRoot(el, root)) {
      matches.push(el);
    }
  }
  return matches;
}

function findFirstOwnedElement(
  root: Element,
  className: string,
): Element | null {
  for (const el of Array.from(root.querySelectorAll(`.${className}`))) {
    if (isOwnedByRoot(el, root)) {
      return el;
    }
  }
  return null;
}

function extractValueClassPattern(element: Element): string | null {
  const valueNodes: Element[] = [];
  for (const el of Array.from(
    element.querySelectorAll('.value, .value-title'),
  )) {
    let current = el.parentElement;
    let nested = false;
    while (current && current !== element) {
      if (isMicroformatRoot(current)) {
        nested = true;
        break;
      }
      current = current.parentElement;
    }
    if (!nested && current === element) {
      valueNodes.push(el);
    }
  }
  if (valueNodes.length === 0) return null;

  const parts: string[] = [];
  for (const node of valueNodes) {
    if (hasClass(node, 'value-title')) {
      const title = node.getAttribute('title')?.trim();
      if (title) parts.push(title);
      continue;
    }
    const tag = node.tagName.toLowerCase();
    if (tag === 'img' || tag === 'area') {
      const alt = node.getAttribute('alt')?.trim();
      if (alt) parts.push(alt);
    } else if (tag === 'data') {
      const val = node.getAttribute('value')?.trim();
      if (val) parts.push(val);
    } else if (tag === 'abbr') {
      const title = node.getAttribute('title')?.trim();
      if (title) parts.push(title);
    } else if (tag === 'time' || tag === 'ins' || tag === 'del') {
      const dt = node.getAttribute('datetime')?.trim();
      if (dt) {
        parts.push(dt);
      } else {
        const text = collapseWhitespace(node.textContent || '');
        if (text) parts.push(text);
      }
    } else {
      const text = collapseWhitespace(node.textContent || '');
      if (text) parts.push(text);
    }
  }

  return parts.length > 0 ? parts.join(' ').trim() : null;
}

function extractPlainProperty(element: Element): string {
  const vcp = extractValueClassPattern(element);
  if (vcp) return collapseWhitespace(vcp);

  const tag = element.tagName.toLowerCase();
  if (tag === 'abbr' || tag === 'link') {
    const title = element.getAttribute('title');
    if (title && title.trim()) return collapseWhitespace(title);
  }
  if (tag === 'data' || tag === 'input') {
    const val = element.getAttribute('value');
    if (val && val.trim()) return collapseWhitespace(val);
  }
  if (tag === 'img' || tag === 'area') {
    const alt = element.getAttribute('alt');
    if (alt && alt.trim()) return collapseWhitespace(alt);
  }

  return collapseWhitespace(element.textContent || '');
}

function extractUrlProperty(element: Element, baseUrl: string): string {
  const tag = element.tagName.toLowerCase();
  const candidates: Array<string | null> = [];

  if (tag === 'a' || tag === 'area' || tag === 'link') {
    candidates.push(element.getAttribute('href'));
  } else if (
    tag === 'img' ||
    tag === 'audio' ||
    tag === 'video' ||
    tag === 'source'
  ) {
    candidates.push(element.getAttribute('src'));
  } else if (tag === 'object') {
    candidates.push(element.getAttribute('data'));
  } else if (tag === 'abbr') {
    candidates.push(element.getAttribute('title'));
  } else if (tag === 'data' || tag === 'input') {
    candidates.push(element.getAttribute('value'));
  } else {
    candidates.push(element.getAttribute('href'), element.getAttribute('src'));
  }

  const vcp = extractValueClassPattern(element);
  if (vcp) candidates.push(vcp);
  candidates.push(collapseWhitespace(element.textContent || ''));

  for (const candidate of candidates) {
    const resolved = safeHttpUrl(candidate, baseUrl);
    if (resolved) return resolved;
  }
  return '';
}

function extractDateTimeProperty(element: Element): string {
  const vcp = extractValueClassPattern(element);
  if (vcp) return vcp;

  const tag = element.tagName.toLowerCase();
  if (tag === 'time' || tag === 'ins' || tag === 'del') {
    const dt = element.getAttribute('datetime')?.trim();
    if (dt) return dt;
  }
  if (tag === 'abbr') {
    const title = element.getAttribute('title')?.trim();
    if (title) return title;
  }
  if (tag === 'data' || tag === 'input') {
    const val = element.getAttribute('value')?.trim();
    if (val) return val;
  }
  return collapseWhitespace(element.textContent || '');
}

function parseIsoOrDateString(raw: string | undefined): Date | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  const parsed = new Date(trimmed);
  if (Number.isFinite(parsed.getTime())) {
    return parsed;
  }
  return undefined;
}

function extractAuthorFromRoot(root: Element): string | undefined {
  const authorEl = findFirstOwnedElement(root, 'p-author');
  if (!authorEl) return undefined;

  const hCard = hasClass(authorEl, 'h-card')
    ? authorEl
    : authorEl.querySelector('.h-card');

  if (hCard) {
    const cardNameEl = findFirstOwnedElement(hCard, 'p-name');
    if (cardNameEl) {
      const name = extractPlainProperty(cardNameEl);
      if (name) return name.slice(0, MAX_AUTHOR_LENGTH);
    }
    const imgAlt = hCard.querySelector('img[alt]')?.getAttribute('alt')?.trim();
    if (imgAlt) return collapseWhitespace(imgAlt).slice(0, MAX_AUTHOR_LENGTH);
    const cardText = extractPlainProperty(hCard);
    if (cardText) return cardText.slice(0, MAX_AUTHOR_LENGTH);
  }

  const plainAuthor = extractPlainProperty(authorEl);
  return plainAuthor ? plainAuthor.slice(0, MAX_AUTHOR_LENGTH) : undefined;
}

function extractImpliedEntryUrl(entry: Element, baseUrl: string): string {
  if (entry.tagName.toLowerCase() === 'a') {
    const resolved = safeHttpUrl(entry.getAttribute('href'), baseUrl);
    if (resolved) return resolved;
  }

  const nameEl = findFirstOwnedElement(entry, 'p-name');
  if (nameEl) {
    if (nameEl.tagName.toLowerCase() === 'a') {
      const resolved = safeHttpUrl(nameEl.getAttribute('href'), baseUrl);
      if (resolved) return resolved;
    }
    const nameAnchor = nameEl.querySelector('a[href]');
    if (nameAnchor) {
      const resolved = safeHttpUrl(nameAnchor.getAttribute('href'), baseUrl);
      if (resolved) return resolved;
    }
  }

  const directAnchors = Array.from(entry.children).filter(
    (child) =>
      child.tagName.toLowerCase() === 'a' && child.hasAttribute('href'),
  );
  if (directAnchors.length === 1) {
    const resolved = safeHttpUrl(
      directAnchors[0].getAttribute('href'),
      baseUrl,
    );
    if (resolved) return resolved;
  }

  return '';
}

function parseEntryElement(
  entry: Element,
  baseUrl: string,
  feedAuthor?: string,
): ParsedMicroformatsItem | null {
  const nameEl = findFirstOwnedElement(entry, 'p-name');
  const title = nameEl ? extractPlainProperty(nameEl) || undefined : undefined;

  const urlEl = findFirstOwnedElement(entry, 'u-url');
  const uidEl = findFirstOwnedElement(entry, 'u-uid');
  const explicitUrl = urlEl ? extractUrlProperty(urlEl, baseUrl) : '';
  const rawUid = uidEl
    ? extractUrlProperty(uidEl, baseUrl) || extractPlainProperty(uidEl)
    : '';
  const uidAsUrl = rawUid ? safeHttpUrl(rawUid, baseUrl) : '';
  const impliedUrl =
    !explicitUrl && !uidAsUrl ? extractImpliedEntryUrl(entry, baseUrl) : '';
  const resolvedUrl = explicitUrl || uidAsUrl || impliedUrl;

  // Reject entries with neither a usable URL nor a title.
  if (!resolvedUrl && !title) {
    return null;
  }

  const elementId = entry.getAttribute('id')?.trim();
  const fallbackUrl =
    resolvedUrl ||
    (elementId ? safeHttpUrl(`#${elementId}`, baseUrl) : '') ||
    baseUrl;
  const guid =
    rawUid ||
    resolvedUrl ||
    (elementId ? `${baseUrl}#${elementId}` : undefined);

  const publishedEl = findFirstOwnedElement(entry, 'dt-published');
  const updatedEl = findFirstOwnedElement(entry, 'dt-updated');
  const published = publishedEl
    ? extractDateTimeProperty(publishedEl) || undefined
    : undefined;
  const updated = updatedEl
    ? extractDateTimeProperty(updatedEl) || undefined
    : undefined;
  const publishedAt =
    parseIsoOrDateString(published) ?? parseIsoOrDateString(updated);

  const contentEl = findFirstOwnedElement(entry, 'e-content');
  const rawContentHtml = contentEl ? contentEl.innerHTML.trim() : '';
  const sanitizedContent = rawContentHtml
    ? sanitizeHtml(rawContentHtml, baseUrl) || undefined
    : undefined;

  const summaryEl = findFirstOwnedElement(entry, 'p-summary');
  const summary = summaryEl
    ? extractPlainProperty(summaryEl) || undefined
    : undefined;

  const author = extractAuthorFromRoot(entry) || feedAuthor;

  const photoEl = findFirstOwnedElement(entry, 'u-photo');
  const imageUrl = photoEl
    ? extractUrlProperty(photoEl, baseUrl) || undefined
    : undefined;

  const categories: string[] = [];
  const seenCategories = new Set<string>();
  for (const catEl of findOwnedElements(entry, 'p-category')) {
    const value = extractPlainProperty(catEl);
    if (!value || seenCategories.has(value)) continue;
    seenCategories.add(value);
    categories.push(value);
    if (categories.length >= MAX_CATEGORIES) break;
  }

  return {
    ...(guid ? { guid } : {}),
    url: fallbackUrl,
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(summary ? { summary } : {}),
    ...(sanitizedContent ? { content: sanitizedContent } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    categories,
    ...(published ? { published } : {}),
    ...(updated ? { updated } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  };
}

function collectTopLevelEntries(container: Document | Element): Element[] {
  const candidates = Array.from(container.querySelectorAll('.h-entry'));
  return candidates.filter((entry) => {
    let parent = entry.parentElement;
    while (parent && parent !== container) {
      if (hasClass(parent, 'h-entry')) {
        return false;
      }
      parent = parent.parentElement;
    }
    return true;
  });
}

function getDocumentLanguage(
  document: Document,
  feedEl?: Element,
): string | undefined {
  const feedLang = feedEl?.getAttribute('lang')?.trim();
  const docLang = document.documentElement?.getAttribute('lang')?.trim();
  return (
    normalizeBcp47Tag(feedLang || '') ??
    normalizeBcp47Tag(docLang || '') ??
    undefined
  );
}

function getDocumentTitle(document: Document): string | undefined {
  const titleText = collapseWhitespace(
    document.querySelector('title')?.textContent || '',
  );
  return titleText || undefined;
}

function getDocumentDescription(document: Document): string | undefined {
  const metaDesc = document
    .querySelector('meta[name="description"]')
    ?.getAttribute('content')
    ?.trim();
  return metaDesc ? collapseWhitespace(metaDesc) : undefined;
}

export function parseMicroformatsFeed(
  document: Document,
  baseUrl: string,
): ParsedMicroformatsFeed | null {
  const effectiveBaseUrl =
    safeHttpUrl(
      document.querySelector('head base[href]')?.getAttribute('href'),
      baseUrl,
    ) || baseUrl;

  const explicitFeeds = Array.from(document.querySelectorAll('.h-feed'));
  for (const feedEl of explicitFeeds) {
    const feedAuthor = extractAuthorFromRoot(feedEl);
    const entryElements = collectTopLevelEntries(feedEl);
    const items: ParsedMicroformatsItem[] = [];
    for (const entryEl of entryElements) {
      const parsed = parseEntryElement(entryEl, effectiveBaseUrl, feedAuthor);
      if (parsed) items.push(parsed);
    }
    if (items.length === 0) continue;

    const nameEl = findFirstOwnedElement(feedEl, 'p-name');
    const summaryEl = findFirstOwnedElement(feedEl, 'p-summary');
    const urlEl = findFirstOwnedElement(feedEl, 'u-url');
    const photoEl = findFirstOwnedElement(feedEl, 'u-photo');

    const title =
      (nameEl ? extractPlainProperty(nameEl) : '') ||
      getDocumentTitle(document);
    const description =
      (summaryEl ? extractPlainProperty(summaryEl) : '') ||
      getDocumentDescription(document);
    const link =
      (urlEl ? extractUrlProperty(urlEl, effectiveBaseUrl) : '') ||
      effectiveBaseUrl;
    const imageUrl =
      (photoEl ? extractUrlProperty(photoEl, effectiveBaseUrl) : '') ||
      undefined;
    const language = getDocumentLanguage(document, feedEl);

    return {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(link ? { link } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(language ? { language } : {}),
      isImplied: false,
      items,
    };
  }

  // Implied h-feed from top-level h-entry elements
  const topLevelEntries = collectTopLevelEntries(document);
  if (topLevelEntries.length === 0) {
    return null;
  }

  const items: ParsedMicroformatsItem[] = [];
  for (const entryEl of topLevelEntries) {
    const parsed = parseEntryElement(entryEl, effectiveBaseUrl);
    if (parsed) items.push(parsed);
  }
  if (items.length === 0) {
    return null;
  }

  const title = getDocumentTitle(document);
  const description = getDocumentDescription(document);
  const language = getDocumentLanguage(document);

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    link: effectiveBaseUrl,
    ...(language ? { language } : {}),
    isImplied: true,
    items,
  };
}
