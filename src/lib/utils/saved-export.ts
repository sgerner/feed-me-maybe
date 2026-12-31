import { escapeMarkdownPlainText } from '#lib/utils/article-highlights.ts';
import { formatHighlightBlockquote } from '#lib/utils/article-markdown.ts';
import { escapeHtmlAttribute } from '#lib/utils/format.ts';
import { stripTrackingParamsFromUrl } from '#lib/utils/tracking-url.ts';

export type SavedExportFormat = 'markdown' | 'json' | 'html';

export const SAVED_EXPORT_SCHEMA_VERSION = 1 as const;

export interface SavedExportHighlight {
  id: string;
  quoteText: string;
  note: string;
  createdAt: string | null;
}

export interface SavedExportArticle {
  id: string;
  title: string;
  url: string;
  feedTitle: string;
  author: string;
  publishedAt: string | null;
  savedAt: string | null;
  read: boolean;
  tags: string[];
  note: string;
  highlights: SavedExportHighlight[];
}

export interface SavedExportJsonEnvelope {
  schemaVersion: typeof SAVED_EXPORT_SCHEMA_VERSION;
  exportedAt: string;
  count: number;
  articles: SavedExportArticle[];
}

export function parseSavedExportFormat(
  raw: string | null | undefined,
): SavedExportFormat | null {
  if (raw === null || raw === undefined) return 'markdown';
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return 'markdown';
  if (
    normalized === 'markdown' ||
    normalized === 'json' ||
    normalized === 'html'
  ) {
    return normalized;
  }
  return null;
}

function normalizeInlineText(value: string | null | undefined): string {
  return (value ?? '').replace(/[\t\n\f\r ]+/g, ' ').trim();
}

function normalizeMultilineText(value: string | null | undefined): string {
  return (value ?? '').replace(/\r\n?/g, '\n').trim();
}

function formatDateDay(isoOrDate: string | null | undefined): string {
  if (!isoOrDate) return '';
  const trimmed = isoOrDate.trim();
  if (!trimmed) return '';
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return trimmed;
}

function toUnixSeconds(isoOrDate: string | null | undefined): number | null {
  if (!isoOrDate) return null;
  const ms = Date.parse(isoOrDate);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.floor(ms / 1000);
}

function formatSavedHighlightMarkdown(highlight: SavedExportHighlight): string {
  const blockquote = formatHighlightBlockquote(highlight.quoteText);
  if (!blockquote) return '';

  const rawNote = normalizeMultilineText(highlight.note);
  if (rawNote) {
    const safeNote = rawNote
      .split('\n')
      .map((line) => escapeMarkdownPlainText(line.trimEnd()))
      .join('\n');
    return `${blockquote}\n\nNote: ${safeNote}`;
  }
  return blockquote;
}

/**
 * Serializes saved articles with personal tags, notes, and highlights into a
 * single Markdown document using the repository's plain-text escaping and
 * highlight formatting conventions.
 */
export function serializeSavedArticlesMarkdown(
  articles: readonly SavedExportArticle[],
): string {
  const sections: string[] = ['# Saved Articles'];
  if (articles.length === 0) {
    return `${sections[0]}\n`;
  }

  for (const article of articles) {
    const title =
      escapeMarkdownPlainText(normalizeInlineText(article.title)) || 'Untitled';
    const articleParts: string[] = [`## ${title}`];

    const metaLines: string[] = [];
    const feedTitle = escapeMarkdownPlainText(
      normalizeInlineText(article.feedTitle),
    );
    if (feedTitle) {
      metaLines.push(`- Source: ${feedTitle}`);
    }
    const author = escapeMarkdownPlainText(normalizeInlineText(article.author));
    if (author) {
      metaLines.push(`- Author: ${author}`);
    }
    const publishedDay = formatDateDay(article.publishedAt);
    if (publishedDay) {
      metaLines.push(`- Published: ${escapeMarkdownPlainText(publishedDay)}`);
    }
    const savedDay = formatDateDay(article.savedAt);
    if (savedDay) {
      metaLines.push(`- Saved: ${escapeMarkdownPlainText(savedDay)}`);
    }
    metaLines.push(`- Status: ${article.read ? 'Read' : 'Unread'}`);

    const cleanTags = article.tags
      .map((tag) => escapeMarkdownPlainText(normalizeInlineText(tag)))
      .filter(Boolean);
    if (cleanTags.length > 0) {
      metaLines.push(`- Tags: ${cleanTags.join(', ')}`);
    }

    const rawUrl = (article.url ?? '').trim();
    if (rawUrl) {
      const cleanUrl = escapeMarkdownPlainText(
        stripTrackingParamsFromUrl(rawUrl),
      );
      if (cleanUrl) {
        metaLines.push(`- URL: ${cleanUrl}`);
      }
    }

    if (metaLines.length > 0) {
      articleParts.push(metaLines.join('\n'));
    }

    const rawNote = normalizeMultilineText(article.note);
    if (rawNote) {
      const safeNote = rawNote
        .split('\n')
        .map((line) => escapeMarkdownPlainText(line.trimEnd()))
        .join('\n');
      articleParts.push(`### Note\n\n${safeNote}`);
    }

    const highlightEntries: string[] = [];
    for (const highlight of article.highlights) {
      const entry = formatSavedHighlightMarkdown(highlight);
      if (entry) {
        highlightEntries.push(entry);
      }
    }
    if (highlightEntries.length > 0) {
      articleParts.push(`### Highlights\n\n${highlightEntries.join('\n\n')}`);
    }

    sections.push(articleParts.join('\n\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

/**
 * Serializes saved articles into a versioned JSON backup envelope.
 */
export function serializeSavedArticlesJson(
  articles: readonly SavedExportArticle[],
  exportedAt: Date | string = new Date(),
): string {
  const exportedAtIso =
    exportedAt instanceof Date
      ? exportedAt.toISOString()
      : new Date(exportedAt).toISOString();
  const envelope: SavedExportJsonEnvelope = {
    schemaVersion: SAVED_EXPORT_SCHEMA_VERSION,
    exportedAt: exportedAtIso,
    count: articles.length,
    articles: articles.map((article) => ({
      ...article,
      tags: [...article.tags],
      highlights: article.highlights.map((highlight) => ({ ...highlight })),
    })),
  };
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

function buildNetscapeDescription(article: SavedExportArticle): string {
  const parts: string[] = [];
  const rawNote = normalizeMultilineText(article.note);
  if (rawNote) {
    parts.push(rawNote);
  }

  const highlightLines: string[] = [];
  for (const highlight of article.highlights) {
    const quote = normalizeMultilineText(highlight.quoteText);
    if (!quote) continue;
    const note = normalizeMultilineText(highlight.note);
    highlightLines.push(note ? `"${quote}" — ${note}` : `"${quote}"`);
  }
  if (highlightLines.length > 0) {
    parts.push(`Highlights:\n${highlightLines.join('\n')}`);
  }

  return parts.join('\n\n');
}

/**
 * Serializes saved articles into a Netscape Bookmark HTML file
 * (`NETSCAPE-Bookmark-file-1`) with `ADD_DATE`, `TAGS`, and `<DD>` notes and
 * highlights, escaping all HTML entities.
 */
export function serializeSavedArticlesNetscapeHtml(
  articles: readonly SavedExportArticle[],
): string {
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Saved Articles</TITLE>',
    '<H1>Saved Articles</H1>',
    '<DL><p>',
  ];

  for (const article of articles) {
    const title = normalizeInlineText(article.title) || 'Untitled';
    const rawUrl = (article.url ?? '').trim();
    const cleanUrl = rawUrl ? stripTrackingParamsFromUrl(rawUrl) : '';
    const addDate =
      toUnixSeconds(article.savedAt) ?? toUnixSeconds(article.publishedAt);
    const cleanTags = article.tags
      .map((tag) => normalizeInlineText(tag))
      .filter(Boolean);

    const attrs: string[] = [`HREF="${escapeHtmlAttribute(cleanUrl)}"`];
    if (addDate !== null) {
      attrs.push(`ADD_DATE="${addDate}"`);
    }
    if (cleanTags.length > 0) {
      attrs.push(`TAGS="${escapeHtmlAttribute(cleanTags.join(','))}"`);
    }

    lines.push(
      `    <DT><A ${attrs.join(' ')}>${escapeHtmlAttribute(title)}</A>`,
    );

    const description = buildNetscapeDescription(article);
    if (description) {
      lines.push(`    <DD>${escapeHtmlAttribute(description)}`);
    }
  }

  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}
