import { stripHtml } from '#lib/server/normalization.ts';

const ARTICLE_BODY_ORIGINS = ['empty', 'summary', 'full', 'crawled'] as const;

export type ArticleBodyOrigin = (typeof ARTICLE_BODY_ORIGINS)[number];

const RICH_MEDIA_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const BLOCK_STRUCTURE_TAG_RE =
  /<(?:h[1-6]|ul|ol|pre|blockquote|table|figure)\b/i;
const CLOSE_P_RE = /<\/p\s*>/i;
const OPEN_P_RE = /<p(?:\s|>|\/)/i;

const MIN_MULTI_BLOCK_ESSAY_CHARS = 200;
const MAX_MULTI_BLOCK_ELLIPSIS_TEASER_CHARS = 1800;

const EXPLICIT_TRUNCATION_NOTICE_RE =
  /\b(?:this (?:post|article|story|issue|episode|entry) is for (?:paying |paid )?subscribers|subscribe to (?:continue|keep) reading|sign in to (?:continue|keep) reading|become a (?:paid |paying )?(?:member|subscriber) to (?:read|continue)|(?:continue|keep) reading on (?:medium|substack|[a-z0-9-]+(?:\.[a-z0-9-]+)+)|read the (?:full|entire|rest of (?:this|the)) (?:post|article|story|entry|essay) (?:on|at)\b)/i;

const AGGREGATOR_STUB_RE =
  /^\s*article url:\s*https?:\/\/\S+[\s\S]{0,260}\b(?:comments url:\s*https?:\/\/\S+|(?:points|#\s*comments)\s*:\s*\d+)/i;

const CMS_SYNDICATION_FOOTER_PLAIN_RE =
  /^(?:the post\b[\s\S]{1,320}?\bappeared first on\b[\s\S]{1,180}|(?:originally|first) published (?:at|on|in)\b[\s\S]{1,200}|this (?:post|article|entry|story) (?:originally |first )?(?:appeared|was published) (?:on|at|in)\b[\s\S]{1,200}|appeared first on\b[\s\S]{1,180}|submitted by\s+\/?u\/[\w-]+\s*(?:\[link\])?\s*(?:\[comments\])?)[.!\s]*$/i;

const READ_MORE_CLASS_TOKEN_RE =
  /\b(?:more-link|read-more(?:-link|-btn|-button)?|excerpt-more|continue-reading(?:-link)?)\b/gi;

const READ_MORE_SINGLE_TAG_CLASS_RE =
  /^<(?:a|span|div|p)\b[\s\S]*\bclass\s*=\s*(?:"[^"]*\b(?:more-link|read-more(?:-link|-btn|-button)?|excerpt-more|continue-reading(?:-link)?)\b[^"]*"|'[^']*\b(?:more-link|read-more(?:-link|-btn|-button)?|excerpt-more|continue-reading(?:-link)?)\b[^']*'|(?:\b(?:more-link|read-more|excerpt-more|continue-reading)\b))[\s\S]*>$/i;

const READ_MORE_ANCHOR_TEXT_RE =
  /^(?:(?:continue|keep)\s+reading(?:\b[\s\S]{0,120})?|read\s+more(?:\s*(?:about|on|at)\b[\s\S]{0,100})?|read\s+(?:the\s+)?(?:rest|full\s+(?:post|article|story|entry|essay))(?:\b[\s\S]{0,80})?|full\s+(?:story|article|post)|view\s+full\s+(?:post|article|story))$/i;

const BRACKETED_OR_ARROW_MORE_RE =
  /^(?:\[\s*more\s*\]|\(\s*more\s*\)|more\s*(?:\.\.\.|…|»|›|→|⇒|⟶))$/iu;

const PLAIN_TEXT_READ_MORE_TAIL_RE =
  /(?:(?:…|\.\.\.|[.!?—–\-\n])\s*(?:read\s+more|continue\s+reading|keep\s+reading|read\s+the\s+(?:rest|full\s+(?:post|article|story|entry|essay)))(?:\s*(?:→|⇒|»|›|\.\.\.|…))?\s*|\[\s*(?:read\s+more|continue\s+reading|more)\s*\]\s*)$/iu;

const BRACKETED_ELLIPSIS_TAIL_RE =
  /(?:\[\s*(?:\.\.\.|…|\.\s*\.\s*\.)\s*\]|\(\s*(?:\.\.\.|…|\.\s*\.\s*\.)\s*\))\s*[»›→]*\s*$/u;

const TRAILING_ELLIPSIS_RE = /(?:\.\.\.|…|\.\s+\.\s+\.)\s*[»›→"”')]*\s*$/u;

function hasMultipleParagraphBlocks(raw: string): boolean {
  const closeMatch = CLOSE_P_RE.exec(raw);
  if (!closeMatch) return false;
  return OPEN_P_RE.test(raw.slice(closeMatch.index + closeMatch[0].length));
}

function hasDoubleLineBreakTag(raw: string): boolean {
  const lower = raw.toLowerCase();
  let searchFrom = 0;
  while (searchFrom < lower.length) {
    const brIdx = lower.indexOf('<br', searchFrom);
    if (brIdx === -1) return false;
    const afterName = lower[brIdx + 3];
    if (afterName && !/[\s/>]/.test(afterName)) {
      searchFrom = brIdx + 3;
      continue;
    }
    const closeAngle = lower.indexOf('>', brIdx + 3);
    if (closeAngle === -1) return false;
    let cursor = closeAngle + 1;
    while (cursor < lower.length && /\s/.test(lower[cursor])) {
      cursor += 1;
    }
    if (lower.startsWith('<br', cursor)) {
      const secondAfter = lower[cursor + 3];
      if (!secondAfter || /[\s/>]/.test(secondAfter)) {
        return lower.indexOf('>', cursor + 3) !== -1;
      }
    }
    searchFrom = closeAngle + 1;
  }
  return false;
}

function hasMultiBlockArticleHtml(raw: string): boolean {
  return (
    BLOCK_STRUCTURE_TAG_RE.test(raw) ||
    hasMultipleParagraphBlocks(raw) ||
    hasDoubleLineBreakTag(raw)
  );
}

function hasClosedHtmlTag(raw: string): boolean {
  let searchFrom = 0;
  while (searchFrom < raw.length) {
    const ltIdx = raw.indexOf('<', searchFrom);
    if (ltIdx === -1) return false;
    const next = raw[ltIdx + 1];
    const third = raw[ltIdx + 2];
    const looksLikeTag =
      Boolean(next) &&
      (/[A-Za-z]/.test(next) ||
        (next === '/' && Boolean(third) && /[A-Za-z]/.test(third)));
    if (!looksLikeTag) {
      searchFrom = ltIdx + 1;
      continue;
    }
    return raw.indexOf('>', ltIdx + 2) !== -1;
  }
  return false;
}

function trimTrailingHorizontalRules(html: string): string {
  let out = html.trimEnd();
  while (out.length > 0) {
    const tailOffset = Math.max(0, out.length - 128);
    const tailLower = out.slice(tailOffset).toLowerCase();
    const relHrIdx = tailLower.lastIndexOf('<hr');
    if (relHrIdx === -1) break;
    const hrIdx = tailOffset + relHrIdx;
    const afterHr = out.slice(hrIdx);
    if (
      !/^<hr\b[\s\S]*>$/i.test(afterHr) ||
      (afterHr.indexOf('>') < afterHr.length - 1 &&
        afterHr.slice(afterHr.indexOf('>') + 1).trim().length > 0)
    ) {
      break;
    }
    out = out.slice(0, hrIdx).trimEnd();
  }
  return out;
}

function inspectAndStripCmsBoilerplate(
  raw: string,
  precomputedPlain?: string,
): {
  cleanedHtml: string;
  strippedFooter: boolean;
  hasExplicitTruncation: boolean;
  isAggregatorStub: boolean;
} {
  const plain = precomputedPlain ?? (raw ? stripHtml(raw) : '');
  const truncationWindow =
    plain.length <= 4000
      ? plain
      : `${plain.slice(0, 800)}\n${plain.slice(-1200)}`;
  const hasExplicitTruncation =
    truncationWindow.length > 0 &&
    EXPLICIT_TRUNCATION_NOTICE_RE.test(truncationWindow);
  const stubWindow = plain.length <= 400 ? plain : plain.slice(0, 400);
  const isAggregatorStub =
    stubWindow.length > 0 && AGGREGATOR_STUB_RE.test(stubWindow);

  let working = trimTrailingHorizontalRules(raw.trim());
  let strippedFooter = false;

  for (let pass = 0; pass < 3 && working.length > 0; pass++) {
    const tailOffset = Math.max(0, working.length - 1600);
    const tailWindowLower = working.slice(tailOffset).toLowerCase();
    const lastP = tailWindowLower.lastIndexOf('<p');
    const lastDiv = tailWindowLower.lastIndexOf('<div');
    const lastSmall = tailWindowLower.lastIndexOf('<small');
    const lastFooter = tailWindowLower.lastIndexOf('<footer');
    const relBlockIdx = Math.max(lastP, lastDiv, lastSmall, lastFooter);
    if (relBlockIdx >= 0) {
      const blockIdx = tailOffset + relBlockIdx;
      const tailHtml = working.slice(blockIdx);
      const tailPlain = stripHtml(tailHtml).trim();
      if (
        tailPlain.length > 0 &&
        tailPlain.length <= 420 &&
        CMS_SYNDICATION_FOOTER_PLAIN_RE.test(tailPlain)
      ) {
        working = trimTrailingHorizontalRules(working.slice(0, blockIdx));
        strippedFooter = true;
        continue;
      }
    }

    if (!hasClosedHtmlTag(working)) {
      const plainTailOffset = Math.max(0, working.length - 600);
      const plainTailLower = working.slice(plainTailOffset).toLowerCase();
      const footerMarkers = [
        'the post ',
        'originally published ',
        'first published ',
        'this post ',
        'this article ',
        'this story ',
        'this entry ',
        'appeared first on ',
        'submitted by ',
      ];
      let matchedPos = -1;
      for (const marker of footerMarkers) {
        const relIdx = plainTailLower.lastIndexOf(marker);
        if (relIdx >= 0) {
          const idx = plainTailOffset + relIdx;
          if (idx > matchedPos) {
            const prevChar = idx === 0 ? '\n' : working[idx - 1];
            if (/[\s.!?]/.test(prevChar)) {
              const candidate = working.slice(idx).trim();
              if (
                candidate.length <= 420 &&
                CMS_SYNDICATION_FOOTER_PLAIN_RE.test(candidate)
              ) {
                matchedPos = idx;
              }
            }
          }
        }
      }
      if (matchedPos >= 0) {
        working = working.slice(0, matchedPos).trimEnd();
        strippedFooter = true;
        continue;
      }
    }

    break;
  }

  return {
    cleanedHtml: working,
    strippedFooter,
    hasExplicitTruncation,
    isAggregatorStub,
  };
}

function hasReadMoreClassTag(rawHtml: string): boolean {
  READ_MORE_CLASS_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = READ_MORE_CLASS_TOKEN_RE.exec(rawHtml)) !== null) {
    const tokenIdx = match.index;
    const openLt = rawHtml.lastIndexOf('<', tokenIdx);
    if (openLt === -1) continue;
    const interveningGt = rawHtml.indexOf('>', openLt);
    if (interveningGt === -1 || interveningGt < tokenIdx) {
      if (interveningGt === -1) return false;
      continue;
    }
    const tagSlice = rawHtml.slice(openLt, interveningGt + 1);
    if (READ_MORE_SINGLE_TAG_CLASS_RE.test(tagSlice)) {
      return true;
    }
  }
  return false;
}

function hasTrailingReadMoreAnchor(rawHtml: string): boolean {
  const tailOffset = Math.max(0, rawHtml.length - 1200);
  const tailSlice = rawHtml.slice(tailOffset);
  const lower = tailSlice.toLowerCase();
  const anchorIdx = lower.lastIndexOf('<a');
  if (anchorIdx === -1) return false;
  const anchorSlice = tailSlice.slice(anchorIdx);
  if (!/^<a(?:\s|>)/i.test(anchorSlice)) return false;
  const closeIdx = anchorSlice.toLowerCase().indexOf('</a>');
  if (closeIdx === -1) return false;
  const afterAnchor = anchorSlice.slice(closeIdx + 4);
  const afterPlain = stripHtml(afterAnchor).trim();
  if (
    afterPlain.length > 0 &&
    !/^[.)\]»›→⇒⟶—–.!?\u2026-]+$/u.test(afterPlain)
  ) {
    return false;
  }
  const anchorHtml = anchorSlice.slice(0, closeIdx + 4);
  const rawAnchorText = stripHtml(anchorHtml).trim();
  if (!rawAnchorText || rawAnchorText.length > 150) return false;
  if (BRACKETED_OR_ARROW_MORE_RE.test(rawAnchorText)) {
    return true;
  }
  const normalizedText = rawAnchorText
    .replace(/^[\s([«‹"“'—–.\u2026-]+|[\s)\]»›→⇒⟶"”'—–.!?\u2026-]+$/gu, '')
    .trim();
  return (
    normalizedText.length > 0 && READ_MORE_ANCHOR_TEXT_RE.test(normalizedText)
  );
}

function hasReadMoreTeaser(rawHtml: string, plainText: string): boolean {
  if (rawHtml.length > 0 && hasReadMoreClassTag(rawHtml)) {
    return true;
  }
  if (rawHtml.length > 0 && hasTrailingReadMoreAnchor(rawHtml)) {
    return true;
  }
  if (plainText.length > 0) {
    const plainTail =
      plainText.length > 240 ? plainText.slice(-240) : plainText;
    if (PLAIN_TEXT_READ_MORE_TAIL_RE.test(plainTail)) {
      return true;
    }
  }
  return false;
}

function hasTrailingEllipsisTeaser(
  cleanedHtml: string,
  cleanedPlain: string,
): boolean {
  if (!cleanedPlain) return false;
  const plainTail =
    cleanedPlain.length > 160 ? cleanedPlain.slice(-160) : cleanedPlain;
  if (BRACKETED_ELLIPSIS_TAIL_RE.test(plainTail)) {
    return true;
  }
  if (
    TRAILING_ELLIPSIS_RE.test(plainTail) &&
    (!hasMultiBlockArticleHtml(cleanedHtml) ||
      cleanedPlain.length < MAX_MULTI_BLOCK_ELLIPSIS_TEASER_CHARS)
  ) {
    return true;
  }
  return false;
}

export function isArticleBodyOrigin(
  value: unknown,
): value is ArticleBodyOrigin {
  return (
    typeof value === 'string' &&
    (ARTICLE_BODY_ORIGINS as readonly string[]).includes(value)
  );
}

/**
 * Normalize legacy or incompatible provenance strings (including reconciled
 * `content_source` values `'extracted'`, `'feed'`, `'feed_full'`,
 * `'feed_summary'`, and `'feed_excerpt'`) into `ArticleBodyOrigin`.
 */
function normalizeLegacyBodyOrigin(
  origin: unknown,
  summary?: unknown,
  content?: unknown,
): ArticleBodyOrigin | null {
  if (isArticleBodyOrigin(origin)) {
    return origin;
  }
  if (origin === 'extracted') {
    return 'crawled';
  }
  if (origin === 'feed' || origin === 'feed_full') {
    return inferBodyOriginFromText(summary, content) === 'empty'
      ? 'empty'
      : 'full';
  }
  if (
    origin === 'summary' ||
    origin === 'feed_summary' ||
    origin === 'feed_excerpt'
  ) {
    return inferBodyOriginFromText(summary, content) === 'empty'
      ? 'empty'
      : 'summary';
  }
  return null;
}

export function inferBodyOriginFromText(
  summary: unknown,
  content: unknown,
  precomputed?: {
    summaryPlain?: string;
    contentPlain?: string;
  },
): 'empty' | 'summary' | 'full' {
  const rawSummary = typeof summary === 'string' ? summary.trim() : '';
  const rawContent = typeof content === 'string' ? content.trim() : '';
  const summaryPlain =
    precomputed?.summaryPlain ?? (rawSummary ? stripHtml(rawSummary) : '');
  const contentPlain =
    precomputed?.contentPlain ?? (rawContent ? stripHtml(rawContent) : '');
  const summaryPlainLen = summaryPlain.length;
  const contentPlainLen = contentPlain.length;
  const hasMedia = rawContent.length > 0 && RICH_MEDIA_RE.test(rawContent);

  if (!summaryPlainLen && !contentPlainLen && !hasMedia && !rawSummary) {
    return 'empty';
  }
  if (!rawContent) {
    return 'summary';
  }

  const contentBoilerplate = inspectAndStripCmsBoilerplate(
    rawContent,
    contentPlain,
  );
  if (
    contentBoilerplate.hasExplicitTruncation ||
    contentBoilerplate.isAggregatorStub
  ) {
    return 'summary';
  }

  const cleanedHtml = contentBoilerplate.cleanedHtml;
  const cleanedPlain = contentBoilerplate.strippedFooter
    ? stripHtml(cleanedHtml)
    : contentPlain;
  const cleanedPlainLen = cleanedPlain.length;
  const cleanedHasMedia =
    cleanedHtml.length > 0 && RICH_MEDIA_RE.test(cleanedHtml);

  if (!cleanedPlainLen && !cleanedHasMedia) {
    return 'summary';
  }

  if (
    hasReadMoreTeaser(rawContent, contentPlain) ||
    (contentBoilerplate.strippedFooter &&
      hasReadMoreTeaser(cleanedHtml, cleanedPlain))
  ) {
    return 'summary';
  }

  if (hasTrailingEllipsisTeaser(cleanedHtml, cleanedPlain)) {
    return 'summary';
  }

  const isMultiBlock = hasMultiBlockArticleHtml(cleanedHtml);
  if (contentBoilerplate.strippedFooter && !isMultiBlock && !cleanedHasMedia) {
    return 'summary';
  }

  const summaryBoilerplate = rawSummary
    ? inspectAndStripCmsBoilerplate(rawSummary, summaryPlain)
    : null;
  const cleanedSummaryPlain = summaryBoilerplate?.strippedFooter
    ? stripHtml(summaryBoilerplate.cleanedHtml)
    : summaryPlain;
  const cleanedSummaryPlainLen = cleanedSummaryPlain.length;
  const summaryHasMedia =
    rawSummary.length > 0 && RICH_MEDIA_RE.test(rawSummary);

  const isMultiBlockEssay =
    isMultiBlock && cleanedPlainLen >= MIN_MULTI_BLOCK_ESSAY_CHARS;

  if (cleanedPlainLen <= cleanedSummaryPlainLen) {
    if (isMultiBlockEssay) {
      return 'full';
    }
    if (!cleanedHasMedia || summaryHasMedia) {
      return 'summary';
    }
  }

  if (!cleanedHasMedia && cleanedPlainLen <= 1200 && !isMultiBlock) {
    const summaryPrefix = cleanedSummaryPlain
      .replace(/(?:\[\s*(?:\.\.\.|…)\s*\]|\.\.\.|…)+$/u, '')
      .trimEnd();
    if (summaryPrefix.length >= 470 && cleanedPlain.startsWith(summaryPrefix)) {
      return 'summary';
    }
  }

  return 'full';
}

export function resolveArticleBodyOrigin(input: {
  bodyOrigin?: unknown;
  contentSource?: unknown;
  summary?: unknown;
  content?: unknown;
}): ArticleBodyOrigin {
  const normalized =
    normalizeLegacyBodyOrigin(input.bodyOrigin, input.summary, input.content) ??
    normalizeLegacyBodyOrigin(
      input.contentSource,
      input.summary,
      input.content,
    );
  if (normalized) {
    return normalized;
  }
  return inferBodyOriginFromText(input.summary, input.content);
}

export function normalizePersistedBodyOrigin(
  origin: unknown,
  sanitizedSummary: string,
  sanitizedContent: string,
): ArticleBodyOrigin {
  const hasSummary =
    stripHtml(sanitizedSummary).length > 0 ||
    RICH_MEDIA_RE.test(sanitizedSummary);
  const hasContent =
    stripHtml(sanitizedContent).length > 0 ||
    RICH_MEDIA_RE.test(sanitizedContent);
  if (!hasSummary && !hasContent) {
    return 'empty';
  }
  const normalized = normalizeLegacyBodyOrigin(
    origin,
    sanitizedSummary,
    sanitizedContent,
  );
  if (
    normalized === 'crawled' ||
    normalized === 'full' ||
    normalized === 'summary'
  ) {
    return normalized;
  }
  return inferBodyOriginFromText(sanitizedSummary, sanitizedContent);
}

export function hasStoredFullArticleBody(article: {
  bodyOrigin?: unknown;
  body_origin?: unknown;
  summary?: unknown;
  content?: unknown;
  resolvedOrigin?: ArticleBodyOrigin;
}): boolean {
  const raw = typeof article.content === 'string' ? article.content : '';
  const hasBody = stripHtml(raw).length > 0 || RICH_MEDIA_RE.test(raw);
  if (!hasBody) return false;
  const origin =
    article.resolvedOrigin ??
    resolveArticleBodyOrigin({
      bodyOrigin: article.bodyOrigin ?? article.body_origin,
      summary: article.summary,
      content: article.content,
    });
  return origin === 'full' || origin === 'crawled';
}

export function shouldCrawlArticleBody(
  origin: ArticleBodyOrigin,
  cssSelector?: string | null,
  removeSelector?: string | null,
): boolean {
  if (origin === 'crawled') return false;
  if (origin === 'empty' || origin === 'summary') return true;
  if (origin === 'full') {
    return Boolean(cssSelector?.trim() || removeSelector?.trim());
  }
  return false;
}
