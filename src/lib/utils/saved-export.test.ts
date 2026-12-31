import { describe, expect, it } from 'vitest';
import {
  parseSavedExportFormat,
  SAVED_EXPORT_SCHEMA_VERSION,
  serializeSavedArticlesJson,
  serializeSavedArticlesMarkdown,
  serializeSavedArticlesNetscapeHtml,
  type SavedExportArticle,
} from './saved-export.ts';

const SAMPLE_ARTICLES: SavedExportArticle[] = [
  {
    id: 'art-1',
    title: 'Safe <script>Markdown</script> & "Quotes"',
    url: 'https://example.com/posts/safe?utm_source=rss&ref=1',
    feedTitle: 'Engineering <Blog>',
    author: 'Ada <Lovelace>',
    publishedAt: '2026-04-10T12:00:00.000Z',
    savedAt: '2026-04-12T15:30:00.000Z',
    read: true,
    tags: ['Security', 'Reading <List>'],
    note: 'Remember <img src=x onerror=alert(1)> escaping.\nSecond line.',
    highlights: [
      {
        id: 'hl-1',
        quoteText: 'Never trust <raw> HTML in exports.',
        note: 'Verify <script>alert(1)</script> is escaped.',
        createdAt: '2026-04-12T15:35:00.000Z',
      },
      {
        id: 'hl-2',
        quoteText: 'Second quote without note.',
        note: '',
        createdAt: '2026-04-12T15:36:00.000Z',
      },
    ],
  },
  {
    id: 'art-2',
    title: 'Minimal Saved Item',
    url: 'https://example.org/minimal',
    feedTitle: '',
    author: '',
    publishedAt: null,
    savedAt: '2026-04-11T08:00:00.000Z',
    read: false,
    tags: [],
    note: '',
    highlights: [],
  },
];

describe('saved-export utilities', () => {
  it('parses valid formats and defaults empty/missing to markdown', () => {
    expect(parseSavedExportFormat(null)).toBe('markdown');
    expect(parseSavedExportFormat(undefined)).toBe('markdown');
    expect(parseSavedExportFormat('')).toBe('markdown');
    expect(parseSavedExportFormat('   ')).toBe('markdown');
    expect(parseSavedExportFormat('MARKDOWN')).toBe('markdown');
    expect(parseSavedExportFormat(' json ')).toBe('json');
    expect(parseSavedExportFormat('Html')).toBe('html');
    expect(parseSavedExportFormat('csv')).toBeNull();
    expect(parseSavedExportFormat('zip')).toBeNull();
  });

  it('serializes Markdown with metadata, tags, notes, highlights, and angle-bracket escaping', () => {
    const markdown = serializeSavedArticlesMarkdown(SAMPLE_ARTICLES);

    expect(markdown).toContain('# Saved Articles');
    expect(markdown).toContain(
      '## Safe &lt;script&gt;Markdown&lt;/script&gt; & "Quotes"',
    );
    expect(markdown).toContain('- Source: Engineering &lt;Blog&gt;');
    expect(markdown).toContain('- Author: Ada &lt;Lovelace&gt;');
    expect(markdown).toContain('- Published: 2026-04-10');
    expect(markdown).toContain('- Saved: 2026-04-12');
    expect(markdown).toContain('- Status: Read');
    expect(markdown).toContain('- Tags: Security, Reading &lt;List&gt;');
    expect(markdown).toContain('- URL: https://example.com/posts/safe?ref=1');
    expect(markdown).toContain(
      '### Note\n\nRemember &lt;img src=x onerror=alert(1)&gt; escaping.\nSecond line.',
    );
    expect(markdown).toContain(
      '### Highlights\n\n> Never trust &lt;raw&gt; HTML in exports.\n\nNote: Verify &lt;script&gt;alert(1)&lt;/script&gt; is escaped.\n\n> Second quote without note.',
    );
    expect(markdown).toContain('## Minimal Saved Item');
    expect(markdown).toContain('- Status: Unread');
    expect(markdown).not.toContain('<script>');
    expect(markdown).not.toContain('<img');
  });

  it('serializes empty Markdown cleanly', () => {
    expect(serializeSavedArticlesMarkdown([])).toBe('# Saved Articles\n');
  });

  it('serializes JSON with versioned envelope, count, and full metadata', () => {
    const json = serializeSavedArticlesJson(
      SAMPLE_ARTICLES,
      '2026-04-15T00:00:00.000Z',
    );
    const parsed = JSON.parse(json) as {
      schemaVersion: number;
      exportedAt: string;
      count: number;
      articles: SavedExportArticle[];
    };

    expect(parsed.schemaVersion).toBe(SAVED_EXPORT_SCHEMA_VERSION);
    expect(parsed.exportedAt).toBe('2026-04-15T00:00:00.000Z');
    expect(parsed.count).toBe(2);
    expect(parsed.articles).toHaveLength(2);
    expect(parsed.articles[0]).toMatchObject({
      id: 'art-1',
      read: true,
      tags: ['Security', 'Reading <List>'],
      note: 'Remember <img src=x onerror=alert(1)> escaping.\nSecond line.',
    });
    expect(parsed.articles[0].highlights).toHaveLength(2);
  });

  it('serializes Netscape Bookmark HTML with ADD_DATE, TAGS, DD notes/highlights, and full entity escaping', () => {
    const html = serializeSavedArticlesNetscapeHtml(SAMPLE_ARTICLES);

    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain(
      '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    );
    const expectedAddDate = Math.floor(
      Date.parse('2026-04-12T15:30:00.000Z') / 1000,
    );
    expect(html).toContain(
      `<DT><A HREF="https://example.com/posts/safe?ref=1" ADD_DATE="${expectedAddDate}" TAGS="Security,Reading &lt;List&gt;">Safe &lt;script&gt;Markdown&lt;/script&gt; &amp; &quot;Quotes&quot;</A>`,
    );
    expect(html).toContain(
      '<DD>Remember &lt;img src=x onerror=alert(1)&gt; escaping.\nSecond line.\n\nHighlights:\n&quot;Never trust &lt;raw&gt; HTML in exports.&quot; — Verify &lt;script&gt;alert(1)&lt;/script&gt; is escaped.\n&quot;Second quote without note.&quot;',
    );
    expect(html).toContain(
      '<DT><A HREF="https://example.org/minimal" ADD_DATE="1775894400">Minimal Saved Item</A>',
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('</DL><p>\n');
  });
});
