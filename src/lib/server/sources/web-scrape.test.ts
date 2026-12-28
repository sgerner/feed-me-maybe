import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/network.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/network.ts')>();
  return {
    ...actual,
    fetchSafe: vi.fn(),
  };
});

import { fetchSafe } from '#lib/server/network.ts';
import {
  MAX_WEB_SCRAPE_ITEMS,
  extractWebScrapeItems,
  fetchWebScrapeSource,
  mergeWebScrapeSourceMetadata,
  parseWebScrapeSourceMetadata,
  validateWebScrapeSelectors,
} from './web-scrape.ts';

const SAMPLE_CHANGELOG_HTML = `<!doctype html>
<html>
  <head>
    <title>Acme Changelog</title>
    <meta name="description" content="Product updates and releases" />
    <link rel="icon" href="/favicon.ico" />
  </head>
  <body>
    <main>
      <article class="release">
        <h2><a href="/releases/v2.0">Release 2.0</a></h2>
        <p class="summary">Major improvements and faster polling.</p>
        <time datetime="2026-06-15T12:00:00Z">June 15, 2026</time>
      </article>
      <article class="release">
        <h2><a href="https://acme.example/releases/v1.9">Release 1.9</a></h2>
        <p class="summary">Bug fixes and polish.</p>
        <time>not-a-valid-date</time>
      </article>
      <article class="release">
        <h2><a href="http://127.0.0.1/internal">Internal link</a></h2>
        <p class="summary">Should be rejected by SSRF guard.</p>
      </article>
      <article class="release">
        <h2><a href="javascript:alert(1)">Unsafe JS link</a></h2>
      </article>
    </main>
  </body>
</html>`;

describe('web-scrape source module', () => {
  beforeEach(() => {
    vi.mocked(fetchSafe).mockReset();
  });

  describe('validateWebScrapeSelectors', () => {
    it('validates required and optional CSS selectors', () => {
      const result = validateWebScrapeSelectors({
        item_selector: ' article.release ',
        title_selector: 'h2',
        link_selector: 'h2 a',
        summary_selector: '.summary',
        date_selector: 'time',
      });
      expect(result).toEqual({
        valid: true,
        selectors: {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
          summary_selector: '.summary',
          date_selector: 'time',
        },
      });
    });

    it('rejects missing required selectors with field-level errors', () => {
      expect(
        validateWebScrapeSelectors({
          title_selector: 'h2',
          link_selector: 'a',
        }),
      ).toEqual({
        valid: false,
        error: 'item_selector is required',
        field: 'item_selector',
      });

      expect(
        validateWebScrapeSelectors({
          item_selector: 'article',
          link_selector: 'a',
        }),
      ).toEqual({
        valid: false,
        error: 'title_selector is required',
        field: 'title_selector',
      });

      expect(
        validateWebScrapeSelectors({
          item_selector: 'article',
          title_selector: 'h2',
        }),
      ).toEqual({
        valid: false,
        error: 'link_selector is required',
        field: 'link_selector',
      });
    });

    it('rejects invalid CSS syntax with the offending field name', () => {
      const invalid = validateWebScrapeSelectors({
        item_selector: 'article[invalid',
        title_selector: 'h2',
        link_selector: 'a',
      });
      expect(invalid.valid).toBe(false);
      if (!invalid.valid) {
        expect(invalid.field).toBe('item_selector');
      }

      const invalidOptional = validateWebScrapeSelectors({
        item_selector: 'article',
        title_selector: 'h2',
        link_selector: 'a',
        date_selector: 'time:::',
      });
      expect(invalidOptional.valid).toBe(false);
      if (!invalidOptional.valid) {
        expect(invalidOptional.field).toBe('date_selector');
      }
    });

    it('preserves unrelated metadata keys when merging selectors', () => {
      const merged = mergeWebScrapeSourceMetadata(
        JSON.stringify({ faviconRetryAt: 12345 }),
        {
          item_selector: 'article',
          title_selector: 'h2',
          link_selector: 'a',
        },
      );
      expect(JSON.parse(merged)).toEqual({
        faviconRetryAt: 12345,
        item_selector: 'article',
        title_selector: 'h2',
        link_selector: 'a',
      });
      expect(parseWebScrapeSourceMetadata(merged)).toEqual({
        item_selector: 'article',
        title_selector: 'h2',
        link_selector: 'a',
      });
    });
  });

  describe('extractWebScrapeItems', () => {
    it('extracts public links, resolves relative URLs, rejects private/non-HTTP URLs, and handles malformed dates safely', () => {
      const result = extractWebScrapeItems(
        SAMPLE_CHANGELOG_HTML,
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
          summary_selector: '.summary',
          date_selector: 'time',
        },
      );

      expect(result.pageTitle).toBe('Acme Changelog');
      expect(result.pageDescription).toBe('Product updates and releases');
      expect(result.imageUrl).toBe('https://acme.example/favicon.ico');
      expect(result.matchedCount).toBe(4);
      expect(result.skippedInvalidLinks).toBe(2);
      expect(result.items).toHaveLength(2);

      expect(result.items[0]).toMatchObject({
        guid: 'https://acme.example/releases/v2.0',
        url: 'https://acme.example/releases/v2.0',
        title: 'Release 2.0',
        summary: 'Major improvements and faster polling.',
        bodyOrigin: 'summary',
      });
      expect(result.items[0].publishedAt?.toISOString()).toBe(
        '2026-06-15T12:00:00.000Z',
      );

      expect(result.items[1]).toMatchObject({
        guid: 'https://acme.example/releases/v1.9',
        url: 'https://acme.example/releases/v1.9',
        title: 'Release 1.9',
        summary: 'Bug fixes and polish.',
        bodyOrigin: 'summary',
      });
      expect(result.items[1].publishedAt).toBeUndefined();
    });

    it('caps extracted items at MAX_WEB_SCRAPE_ITEMS (100)', () => {
      const rows = Array.from(
        { length: 125 },
        (_, i) => `<li><a href="/post/${i}">Post ${i}</a></li>`,
      ).join('');
      const html = `<html><body><ul>${rows}</ul></body></html>`;

      const result = extractWebScrapeItems(
        html,
        'https://blog.example/archive',
        {
          item_selector: 'ul > li',
          title_selector: 'a',
          link_selector: 'a',
        },
      );

      expect(result.matchedCount).toBe(125);
      expect(result.items).toHaveLength(MAX_WEB_SCRAPE_ITEMS);
      expect(result.items[0].url).toBe('https://blog.example/post/0');
      expect(result.items[99].url).toBe('https://blog.example/post/99');
    });

    it('supports item_selector matching anchor elements directly', () => {
      const html = `<html><body><a class="post" href="/notes/1">Note One</a></body></html>`;
      const result = extractWebScrapeItems(html, 'https://notes.example/', {
        item_selector: 'a.post',
        title_selector: 'a',
        link_selector: 'a',
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe('Note One');
      expect(result.items[0].url).toBe('https://notes.example/notes/1');
      expect(result.items[0].bodyOrigin).toBe('empty');
    });

    it('resolves relative item and icon links against an absolute head base[href]', () => {
      const html = `<!doctype html>
<html>
  <head>
    <base href="https://cdn.acme.example/docs/v2/" />
    <base href="https://ignored.acme.example/other/" />
    <link rel="icon" href="assets/favicon.png" />
  </head>
  <body>
    <article class="post">
      <h2><a href="guides/getting-started">Getting Started</a></h2>
    </article>
    <article class="post">
      <h2><a href="https://acme.example/blog/announcement">Announcement</a></h2>
    </article>
  </body>
</html>`;

      const result = extractWebScrapeItems(
        html,
        'https://acme.example/changelog',
        {
          item_selector: 'article.post',
          title_selector: 'h2',
          link_selector: 'h2 a',
        },
      );

      expect(result.imageUrl).toBe(
        'https://cdn.acme.example/docs/v2/assets/favicon.png',
      );
      expect(result.items).toHaveLength(2);
      expect(result.items[0]).toMatchObject({
        guid: 'https://cdn.acme.example/docs/v2/guides/getting-started',
        url: 'https://cdn.acme.example/docs/v2/guides/getting-started',
        title: 'Getting Started',
      });
      expect(result.items[1]).toMatchObject({
        guid: 'https://acme.example/blog/announcement',
        url: 'https://acme.example/blog/announcement',
        title: 'Announcement',
      });
    });

    it('resolves relative item and icon links against a relative head base[href]', () => {
      const html = `<!doctype html>
<html>
  <head>
    <base href="/archive/2026/" />
    <link rel="apple-touch-icon" href="icons/touch.png" />
  </head>
  <body>
    <article class="post">
      <h2><a href="june/release-notes">June Release Notes</a></h2>
    </article>
  </body>
</html>`;

      const result = extractWebScrapeItems(
        html,
        'https://acme.example/changelog',
        {
          item_selector: 'article.post',
          title_selector: 'h2',
          link_selector: 'h2 a',
        },
      );

      expect(result.imageUrl).toBe(
        'https://acme.example/archive/2026/icons/touch.png',
      );
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        guid: 'https://acme.example/archive/2026/june/release-notes',
        url: 'https://acme.example/archive/2026/june/release-notes',
        title: 'June Release Notes',
      });
    });

    it('falls back to pageUrl when head base[href] is private or non-HTTP', () => {
      const privateBaseHtml = `<!doctype html>
<html>
  <head>
    <base href="http://127.0.0.1/internal/" />
    <link rel="icon" href="favicon.ico" />
  </head>
  <body>
    <article class="post">
      <h2><a href="releases/v3">Release 3</a></h2>
    </article>
  </body>
</html>`;

      const privateResult = extractWebScrapeItems(
        privateBaseHtml,
        'https://acme.example/news/index.html',
        {
          item_selector: 'article.post',
          title_selector: 'h2',
          link_selector: 'h2 a',
        },
      );

      expect(privateResult.imageUrl).toBe(
        'https://acme.example/news/favicon.ico',
      );
      expect(privateResult.items).toHaveLength(1);
      expect(privateResult.items[0]).toMatchObject({
        guid: 'https://acme.example/news/releases/v3',
        url: 'https://acme.example/news/releases/v3',
      });

      const nonHttpBaseHtml = `<!doctype html>
<html>
  <head>
    <base href="javascript:alert(1)" />
    <link rel="icon" href="favicon.ico" />
  </head>
  <body>
    <article class="post">
      <h2><a href="releases/v4">Release 4</a></h2>
    </article>
  </body>
</html>`;

      const nonHttpResult = extractWebScrapeItems(
        nonHttpBaseHtml,
        'https://acme.example/news/index.html',
        {
          item_selector: 'article.post',
          title_selector: 'h2',
          link_selector: 'h2 a',
        },
      );

      expect(nonHttpResult.imageUrl).toBe(
        'https://acme.example/news/favicon.ico',
      );
      expect(nonHttpResult.items).toHaveLength(1);
      expect(nonHttpResult.items[0]).toMatchObject({
        guid: 'https://acme.example/news/releases/v4',
        url: 'https://acme.example/news/releases/v4',
      });
    });
  });

  describe('fetchWebScrapeSource', () => {
    it('fetches HTML through fetchSafe, forwards conditional/auth headers, and returns FetchResult', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(SAMPLE_CHANGELOG_HTML, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            etag: '"v2"',
            'last-modified': 'Mon, 15 Jun 2026 12:00:00 GMT',
          },
        }),
        finalUrl: 'https://acme.example/changelog',
        permanentRedirect: false,
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
          summary_selector: '.summary',
          date_selector: 'time',
        },
        {
          etag: '"v1"',
          lastModified: 'Sun, 14 Jun 2026 12:00:00 GMT',
          authorization: 'Basic dXNlcjpwYXNz',
          cookie: 'session=abc',
          userAgent: 'CustomAgent/1.0',
        },
      );

      expect(fetchSafe).toHaveBeenCalledWith(
        'https://acme.example/changelog',
        expect.objectContaining({
          headers: expect.objectContaining({
            'If-None-Match': '"v1"',
            'If-Modified-Since': 'Sun, 14 Jun 2026 12:00:00 GMT',
            Authorization: 'Basic dXNlcjpwYXNz',
            Cookie: 'session=abc',
            'User-Agent': 'CustomAgent/1.0',
          }),
        }),
        expect.objectContaining({
          allowedContentTypes: ['text/html', 'application/xhtml+xml'],
        }),
      );
      expect(result.success).toBe(true);
      expect(result.title).toBe('Acme Changelog');
      expect(result.items).toHaveLength(2);
      expect(result.matchedCount).toBe(4);
      expect(result.etag).toBe('"v2"');
    });

    it('handles 304 Not Modified while preserving etag and lastModified', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(null, { status: 304 }),
        finalUrl: 'https://acme.example/changelog',
        permanentRedirect: false,
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'a',
        },
        {
          etag: '"v2"',
          lastModified: 'Mon, 15 Jun 2026 12:00:00 GMT',
        },
      );

      expect(result.success).toBe(true);
      expect(result.notModified).toBe(true);
      expect(result.httpStatus).toBe(304);
      expect(result.etag).toBe('"v2"');
      expect(result.lastModified).toBe('Mon, 15 Jun 2026 12:00:00 GMT');
    });

    it('returns field-level error when item_selector matches zero elements', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response('<html><body><p>Empty</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
        finalUrl: 'https://acme.example/changelog',
        permanentRedirect: false,
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: '.does-not-exist',
          title_selector: 'h2',
          link_selector: 'a',
        },
      );

      expect(result.success).toBe(false);
      expect(result.errorField).toBe('item_selector');
      expect(result.error).toContain('0 elements');
    });

    it('preserves pageUrl as subscriptionUrl on temporary redirects (200) while resolving relative links against finalUrl', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(SAMPLE_CHANGELOG_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        finalUrl: 'https://mirror.acme.example/updates/changelog',
        permanentRedirect: false,
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
          summary_selector: '.summary',
          date_selector: 'time',
        },
      );

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe('https://acme.example/changelog');
      expect(result.permanentRedirect).toBeUndefined();
      expect(result.link).toBe('https://mirror.acme.example/updates/changelog');
      expect(result.imageUrl).toBe('https://mirror.acme.example/favicon.ico');
      expect(result.items[0].url).toBe(
        'https://mirror.acme.example/releases/v2.0',
      );
    });

    it('preserves pageUrl as subscriptionUrl on temporary redirects (304)', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(null, { status: 304 }),
        finalUrl: 'https://mirror.acme.example/updates/changelog',
        permanentRedirect: false,
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'a',
        },
        { etag: '"v2"' },
      );

      expect(result.success).toBe(true);
      expect(result.notModified).toBe(true);
      expect(result.httpStatus).toBe(304);
      expect(result.subscriptionUrl).toBe('https://acme.example/changelog');
      expect(result.permanentRedirect).toBeUndefined();
    });

    it('preserves pageUrl on mixed redirect chains while forwarding permanentRedirectUrl', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(SAMPLE_CHANGELOG_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        finalUrl: 'https://temp.acme.example/changelog',
        permanentRedirect: false,
        permanentRedirectUrl: 'https://mid.acme.example/changelog',
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
        },
      );

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe('https://acme.example/changelog');
      expect(result.permanentRedirect).toBeUndefined();
      expect(result.permanentRedirectUrl).toBe(
        'https://mid.acme.example/changelog',
      );
      expect(result.items[0].url).toBe(
        'https://temp.acme.example/releases/v2.0',
      );
    });

    it('adopts finalUrl as subscriptionUrl on permanent redirects (200)', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(SAMPLE_CHANGELOG_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        finalUrl: 'https://new.acme.example/changelog',
        permanentRedirect: true,
        permanentRedirectUrl: 'https://new.acme.example/changelog',
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
        },
      );

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe('https://new.acme.example/changelog');
      expect(result.permanentRedirect).toBe(true);
      expect(result.permanentRedirectUrl).toBe(
        'https://new.acme.example/changelog',
      );
      expect(result.items[0].url).toBe(
        'https://new.acme.example/releases/v2.0',
      );
    });

    it('adopts finalUrl as subscriptionUrl on permanent redirects (304)', async () => {
      vi.mocked(fetchSafe).mockResolvedValue({
        response: new Response(null, { status: 304 }),
        finalUrl: 'https://new.acme.example/changelog',
        permanentRedirect: true,
        permanentRedirectUrl: 'https://new.acme.example/changelog',
      });

      const result = await fetchWebScrapeSource(
        'https://acme.example/changelog',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'a',
        },
        { etag: '"v2"' },
      );

      expect(result.success).toBe(true);
      expect(result.notModified).toBe(true);
      expect(result.httpStatus).toBe(304);
      expect(result.subscriptionUrl).toBe('https://new.acme.example/changelog');
      expect(result.permanentRedirect).toBe(true);
      expect(result.permanentRedirectUrl).toBe(
        'https://new.acme.example/changelog',
      );
    });

    it('decodes windows-1252 HTML pages declared via meta charset and HTTP Content-Type without replacement characters', async () => {
      const toBytes = (parts: Array<string | number>) => {
        const out: number[] = [];
        for (const part of parts) {
          if (typeof part === 'number') {
            out.push(part);
          } else {
            for (let i = 0; i < part.length; i += 1) {
              out.push(part.charCodeAt(i));
            }
          }
        }
        return new Uint8Array(out);
      };

      const metaDeclaredBytes = toBytes([
        '<!doctype html><html><head><meta charset="windows-1252"><title>Caf',
        0xe9,
        ' Notes</title></head><body><article class="release"><h2><a href="/notes/1">',
        0x93,
        'Caf',
        0xe9,
        ' ',
        0x97,
        ' Edition',
        0x94,
        '</a></h2><p class="summary">M',
        0xfc,
        'nchen update: 5',
        0x80,
        '</p></article></body></html>',
      ]);

      vi.mocked(fetchSafe).mockResolvedValueOnce({
        response: new Response(metaDeclaredBytes, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
        finalUrl: 'https://legacy.example/notes',
        permanentRedirect: false,
      });

      const metaResult = await fetchWebScrapeSource(
        'https://legacy.example/notes',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
          summary_selector: '.summary',
        },
      );

      expect(metaResult.success).toBe(true);
      expect(metaResult.title).toBe('Café Notes');
      expect(metaResult.items).toHaveLength(1);
      expect(metaResult.items[0].title).toBe('“Café — Edition”');
      expect(metaResult.items[0].summary).toBe('München update: 5€');
      expect(metaResult.items[0].title).not.toContain('\uFFFD');
      expect(metaResult.items[0].summary).not.toContain('\uFFFD');

      const headerDeclaredBytes = toBytes([
        '<!doctype html><html><head><title>Caf',
        0xe9,
        ' Header</title></head><body><article class="release"><h2><a href="/notes/2">R',
        0xe9,
        'sum',
        0xe9,
        ' ',
        0x97,
        ' Guide</a></h2><p class="summary">Price: 10',
        0x80,
        '</p></article></body></html>',
      ]);

      vi.mocked(fetchSafe).mockResolvedValueOnce({
        response: new Response(headerDeclaredBytes, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=windows-1252' },
        }),
        finalUrl: 'https://legacy.example/header-notes',
        permanentRedirect: false,
      });

      const headerResult = await fetchWebScrapeSource(
        'https://legacy.example/header-notes',
        {
          item_selector: 'article.release',
          title_selector: 'h2',
          link_selector: 'h2 a',
          summary_selector: '.summary',
        },
      );

      expect(headerResult.success).toBe(true);
      expect(headerResult.title).toBe('Café Header');
      expect(headerResult.items[0].title).toBe('Résumé — Guide');
      expect(headerResult.items[0].summary).toBe('Price: 10€');
    });
  });
});
