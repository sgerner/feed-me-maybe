import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseHTML } from 'linkedom';
import { marked } from 'marked';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.ts';
import LoginPage from '../../routes/login/+page.svelte';
import {
  MAX_OPEN_TAG_DEPTH,
  countUserContentIds,
  decodeHtmlBytes,
  decodeHtmlEntities,
  decodeXmlBytes,
  escapeHtmlAttribute,
  extractArticleHeadings,
  extractSameDocumentFragment,
  findDoctypeEnd,
  findTagEnd,
  formatContent,
  formatReadingProgressPill,
  isDoctypeDeclarationAt,
  isHtmlOpenTagDelimiter,
  isHtmlWhitespace,
  isUsableImageSrc,
  normalizeComparablePathname,
  normalizeFragmentHref,
  normalizeUserContentId,
  parseOpeningTagAttributes,
  parseSrcsetCandidates,
  renderContent,
  resolveReaderAnchorFocusTarget,
  restoresUserContentIds,
  sanitizeHtml,
  scanNamedOpeningTags,
  scanOpeningTagEnd,
  serializeSrcsetCandidates,
  shouldToggleReaderOutline,
  skipHtmlProlog,
  stripDoctypeDeclarations,
  stripHtmlComments,
  stripHtmlToText,
  toAsciiLowerCase,
} from './format';

describe('formatContent', () => {
  it('renders markdown formatting and links', () => {
    const html = formatContent('**bold** [link](https://example.com)');

    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">link</a>',
    );
  });

  it('reuses a module-scoped marked.Renderer without per-call allocations while preserving link and GFM behavior', () => {
    const parseSpy = vi.spyOn(marked, 'parse');
    try {
      const seenRenderers = new Set<unknown>();

      const first = formatContent(
        'See [section](#intro "Intro") and [Reddit](/r/sveltejs "Subreddit")\nline two',
        'https://www.reddit.com',
      );
      const second = formatContent(
        'Autolink https://example.org/docs and `inline` **markdown**',
        'https://www.reddit.com',
      );

      expect(parseSpy).toHaveBeenCalledTimes(2);
      for (const [, options] of parseSpy.mock.calls) {
        expect(options).toMatchObject({
          gfm: true,
          breaks: true,
          async: false,
        });
        seenRenderers.add((options as { renderer?: unknown })?.renderer);
      }
      expect(seenRenderers.size).toBe(1);

      expect(first).toContain(
        '<a href="#user-content-intro" title="Intro">section</a>',
      );
      expect(first).not.toContain('href="#user-content-intro" target="_blank"');
      expect(first).toContain(
        '<a href="https://www.reddit.com/r/sveltejs" title="Subreddit" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Reddit</a>',
      );
      expect(first).toContain('<br />');
      expect(second).toContain(
        '<a href="https://example.org/docs" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">https://example.org/docs</a>',
      );
      expect(second).toContain('<code>inline</code>');
      expect(second).toContain('<strong>markdown</strong>');
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('preserves literal HTML while normalizing links', () => {
    const html = renderContent(
      '<p><a href="https://example.com">example</a></p>',
    );

    expect(html).toContain('<p><a href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('preserves escaped generics, comparisons, and JSX inside raw HTML documents', () => {
    const html = renderContent(
      '<p>When <code>a &lt; b &amp;&amp; c &gt; d</code>, use <code>Array&lt;T&gt;</code>.</p><pre><code>return &lt;Widget items={list} /&gt;;</code></pre>',
    );

    expect(html).toContain('<code>a &lt; b &amp;&amp; c &gt; d</code>');
    expect(html).toContain('<code>Array&lt;T&gt;</code>');
    expect(html).toContain(
      '<pre tabindex="0"><code>return &lt;Widget items={list} /&gt;;</code></pre>',
    );
  });

  it('decodes fully entity-escaped html bodies when no raw tags exist', () => {
    const html = renderContent(
      '&lt;p&gt;&lt;a href="https://example.com"&gt;example&lt;/a&gt;&lt;/p&gt;',
    );

    expect(html).toBe(
      '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">example</a></p>',
    );
    expect(decodeHtmlEntities('Plain ASCII without ampersands')).toBe(
      'Plain ASCII without ampersands',
    );
    expect(
      decodeHtmlEntities(
        '&ldquo;Smart&rdquo; &lsquo;quotes&rsquo; &ndash; &mdash; &hellip;',
      ),
    ).toBe('“Smart” ‘quotes’ – — …');
  });

  it('preserves table structure, prefixed header IDs, fragment links, details/summary, focusable pre, and image link aria-labels', () => {
    const html = sanitizeHtml(
      '<table><caption>Quarterly metrics</caption><colgroup><col span="2"></colgroup><thead><tr><th id="col-name" scope="col">Name</th></tr></thead><tbody><tr><td headers="col-name">Alpha</td></tr></tbody></table><details open><summary>More</summary><p><a href="#col-name">Jump to table</a></p></details><a href="https://example.com/chart"><img src="https://example.com/chart.png" alt="Revenue chart"></a><a href="https://example.com/raw"><img src="https://example.com/raw.png"></a>',
    );

    expect(html).toContain('<caption>Quarterly metrics</caption>');
    expect(html).toContain('<colgroup><col span="2" /></colgroup>');
    expect(html).toContain(
      '<th id="user-content-col-name" scope="col">Name</th>',
    );
    expect(html).toContain('<td headers="user-content-col-name">Alpha</td>');
    expect(html).toContain('<details open=""><summary>More</summary>');
    expect(html).toContain(
      '<a href="#user-content-col-name">Jump to table</a>',
    );
    expect(html).not.toContain('href="#user-content-col-name" target="_blank"');
    expect(html).toContain('aria-label="Revenue chart"');
    expect(html).toContain('aria-label="https://example.com/raw"');
    expect(html).toContain(
      '<a href="https://example.com/chart" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Revenue chart" data-image-link="true">',
    );
    expect(html).toContain(
      '<a href="https://example.com/raw" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="https://example.com/raw" data-image-link="true">',
    );
  });

  it('parses srcset candidates consistently and marks only standalone web image anchors with data-image-link', () => {
    const candidates = parseSrcsetCandidates(
      'javascript:alert(1) 1x, /img/small.webp 400w,//cdn.example.com/large.webp 1200w, data:image/gif;base64,AAAA 2x, /img/retina.webp 2x',
      (raw) => {
        if (!raw) return undefined;
        if (raw.startsWith('//')) return `https:${raw}`;
        try {
          return new URL(raw, 'https://example.com/posts/1').href;
        } catch {
          return raw;
        }
      },
    );

    expect(candidates).toEqual([
      {
        url: 'https://example.com/img/small.webp',
        descriptor: '400w',
        width: 400,
      },
      {
        url: 'https://cdn.example.com/large.webp',
        descriptor: '1200w',
        width: 1200,
      },
      {
        url: 'https://example.com/img/retina.webp',
        descriptor: '2x',
        density: 2,
      },
    ]);

    expect(
      serializeSrcsetCandidates(
        'javascript:alert(1) 1x, https://example.com/a.webp 400w, https://example.com/b.webp 2x',
      ),
    ).toBe('https://example.com/a.webp 400w, https://example.com/b.webp 2x');

    const mixedHtml = [
      '<a href="https://example.com/full.jpg" aria-label="Author label"><picture><source srcset="/img/pic.webp 800w" type="image/webp"><img src="/img/pic.jpg" alt="Pic"></picture></a>',
      '<a href="https://example.com/article" data-image-link="true"><img src="/img/icon.png" alt=""> Read article</a>',
      '<a href="#section-1"><img src="/img/jump.png" alt="Jump"></a>',
      '<a href="mailto:test@example.com"><img src="/img/mail.png" alt="Email"></a>',
      '<a href="https://example.com/broken"><img src="javascript:alert(1)" alt="Broken"></a>',
      '<a name="fig-1" data-image-link="true"><img src="/img/fig-1.png" alt="Figure 1"></a>',
      '<a href="https://example.com/text" data-image-link="true">Plain link</a>',
    ].join('');

    const once = sanitizeHtml(mixedHtml, 'https://example.com/blog/');
    const twice = renderContent(once, 'https://example.com/blog/');

    expect(once).toBe(twice);
    expect(once).toContain(
      '<a href="https://example.com/full.jpg" aria-label="Author label" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" data-image-link="true">',
    );
    expect(once).not.toContain(
      'href="https://example.com/article" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" data-image-link',
    );
    expect(once).not.toContain(
      'href="#user-content-section-1" aria-label="Jump" data-image-link',
    );
    expect(once).not.toContain(
      'mailto:test@example.com" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Email" data-image-link',
    );
    expect(once).not.toContain(
      'href="https://example.com/broken" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Broken" data-image-link',
    );
    expect(once).toContain(
      '<a id="user-content-fig-1"><img src="https://example.com/img/fig-1.png" alt="Figure 1" referrerpolicy="no-referrer" /></a>',
    );
    expect(once).toContain(
      '<a href="https://example.com/text" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Plain link</a>',
    );
  });

  it('prefixes safe footnote IDs idempotently across elements and rewrites #fragment links without target="_blank"', () => {
    const rawFootnoteHtml =
      '<p>Claim<sup id="fnref:1"><a href="#fn:1">[1]</a></sup></p><ol><li id="fn:1">Source note <a href="#fnref%3A1">↩</a></li></ol>';
    const once = sanitizeHtml(rawFootnoteHtml, 'https://example.com/post');
    const twice = renderContent(once, 'https://example.com/post');

    expect(once).toContain('<sup id="user-content-fnref:1">');
    expect(once).toContain('<a href="#user-content-fn:1">[1]</a>');
    expect(once).toContain('<li id="user-content-fn:1">');
    expect(once).toContain('<a href="#user-content-fnref:1">↩</a>');
    expect(once).not.toContain('target="_blank"');
    expect(twice).toBe(once);

    expect(normalizeUserContentId('user-content-fn-1')).toBe(
      'user-content-fn-1',
    );
    expect(normalizeUserContentId('USER-CONTENT-user-content-fn-1')).toBe(
      'user-content-fn-1',
    );
    expect(
      normalizeUserContentId('  User-Content-USER-CONTENT-user-content-fn-1  '),
    ).toBe('user-content-fn-1');
    expect(normalizeUserContentId(`${'user-content-'.repeat(100)}Marker`)).toBe(
      'user-content-Marker',
    );
    expect(
      normalizeUserContentId('USER-CONTENT-user-content-'),
    ).toBeUndefined();
    expect(normalizeUserContentId('a'.repeat(200))).toBe(
      `user-content-${'a'.repeat(200)}`,
    );
    expect(normalizeUserContentId(`user-content-${'a'.repeat(200)}`)).toBe(
      `user-content-${'a'.repeat(200)}`,
    );
    expect(normalizeUserContentId('a'.repeat(201))).toBeUndefined();
    expect(normalizeFragmentHref('#user-content-fn-1')).toBe(
      '#user-content-fn-1',
    );
    expect(normalizeFragmentHref('#USER-CONTENT-fnref%3A1')).toBe(
      '#user-content-fnref:1',
    );

    const md = formatContent('Jump to [note](#fn-2) or [ext](mailto:a@b.co).');
    expect(md).toContain('<a href="#user-content-fn-2">note</a>');
    expect(md).not.toContain('href="#user-content-fn-2" target="_blank"');
    expect(md).toContain(
      '<a href="mailto:a@b.co" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">ext</a>',
    );

    const strippedFootnotes =
      '<p>Claim<sup><a href="#fn:1">[1]</a></sup></p><ol><li>Source note <a href="#fnref%3A1">↩</a></li></ol>';
    expect(stripHtmlToText(once)).toBe('Claim [1] Source note ↩');
    expect(stripHtmlToText(null)).toBe('');
    expect(countUserContentIds(once)).toBe(2);
    expect(countUserContentIds(strippedFootnotes)).toBe(0);
    expect(restoresUserContentIds(once, strippedFootnotes)).toBe(true);
    expect(
      restoresUserContentIds(
        once,
        strippedFootnotes,
        stripHtmlToText(once).length,
      ),
    ).toBe(true);
    expect(
      restoresUserContentIds(
        once,
        strippedFootnotes,
        stripHtmlToText(once).length + 10,
      ),
    ).toBe(false);
    expect(restoresUserContentIds(strippedFootnotes, once)).toBe(false);
    expect(
      restoresUserContentIds(
        '<p id="user-content-fn1">Other [1] Source note ↩</p>',
        strippedFootnotes,
      ),
    ).toBe(false);
  });

  it('bounds runtime linearly and rejects oversized id, #fragment, and table headers inputs', () => {
    const prefix = 'user-content-';
    const smallHtml = `<p id="${prefix.repeat(3000)}Marker">Small marker check</p>`;
    const largeHtml = `<p id="${prefix.repeat(12000)}Marker">Large marker check</p>`;
    const fragmentHtml = `<p><a href="#${prefix.repeat(12000)}Marker">Polled marker check</a></p>`;
    const headersHtml = `<table><tr><td headers="${prefix.repeat(12000)}Marker">Cell check</td></tr></table>`;

    // Warm up JIT paths before timing assertions.
    sanitizeHtml('<p id="warmup"><a href="#warmup">Warmup</a></p>');

    const t0 = performance.now();
    const smallResult = sanitizeHtml(smallHtml);
    const t1 = performance.now();
    const largeResult = sanitizeHtml(largeHtml);
    const t2 = performance.now();
    const fragmentResult = sanitizeHtml(fragmentHtml);
    const t3 = performance.now();
    const headersResult = sanitizeHtml(headersHtml);
    const t4 = performance.now();

    const smallMs = t1 - t0;
    const largeMs = t2 - t1;
    const fragmentMs = t3 - t2;
    const headersMs = t4 - t3;

    expect(smallResult).toBe('<p>Small marker check</p>');
    expect(largeResult).toBe('<p>Large marker check</p>');
    expect(fragmentResult).toBe('<p><a>Polled marker check</a></p>');
    expect(headersResult).toBe('<table><tr><td>Cell check</td></tr></table>');

    expect(smallMs).toBeLessThan(50);
    expect(largeMs).toBeLessThan(50);
    expect(fragmentMs).toBeLessThan(50);
    expect(headersMs).toBeLessThan(50);
    expect(largeMs).toBeLessThan(Math.max(smallMs, 5) * 8);

    const manyHeaderTokens = Array.from(
      { length: 100 },
      (_, idx) => `col-${idx}`,
    ).join(' ');
    const cappedHeadersResult = sanitizeHtml(
      `<table><tr><td headers="${manyHeaderTokens}">Capped</td></tr></table>`,
    );
    const headersMatch = cappedHeadersResult.match(/headers="([^"]+)"/);
    expect(headersMatch).not.toBeNull();
    expect(headersMatch![1].split(' ')).toHaveLength(64);
  });

  it('runs sanitizeHtml, renderContent, and stripHtmlToText in linear time on 40,000-space <a> attributes and 40,000 unclosed < runs', () => {
    const spaces40k = ' '.repeat(40_000);
    const unclosedLt10k = '<'.repeat(10_000);
    const unclosedLt40k = '<'.repeat(40_000);

    const textAnchor40k = `<p><a href="https://fixture.example/post-large" title="${spaces40k}" data-image-link="true">marker-large</a></p>`;
    const standaloneImageAnchor40k = `<p><a href="https://fixture.example/full.jpg" title="${spaces40k}" ${spaces40k}><img src="https://fixture.example/thumb.jpg" alt="Diagram"></a></p>`;
    const authoredAriaAnchor40k = `<p><a href="https://fixture.example/authored.jpg" aria-label="Custom label" title="${spaces40k}"><img src="https://fixture.example/thumb.jpg" alt="Ignored fallback"></a></p>`;
    const nonImageSchemeAnchors40k = [
      `<a href="#section-target" title="${spaces40k}"><img src="https://fixture.example/jump.png" alt="Jump"></a>`,
      `<a href="mailto:ops@fixture.example" title="${spaces40k}"><img src="https://fixture.example/mail.png" alt="Mail"></a>`,
      `<a href="tel:+15551234567" title="${spaces40k}"><img src="https://fixture.example/phone.png" alt="Call"></a>`,
    ].join('');

    // Warm up JIT paths before timing assertions.
    sanitizeHtml(
      '<p><a href="https://fixture.example/w" title="   "><img src="https://fixture.example/w.jpg" alt="w"></a></p>',
    );
    renderContent('<p><a href="https://fixture.example/w">w</a></p>');
    stripHtmlToText('<p>warmup</p><<<');

    const tSanitizeTextStart = performance.now();
    const sanitizedTextOnce = sanitizeHtml(textAnchor40k);
    const sanitizeTextMs = performance.now() - tSanitizeTextStart;

    const tRenderTextStart = performance.now();
    const renderedTextTwice = renderContent(sanitizedTextOnce);
    const renderTextMs = performance.now() - tRenderTextStart;

    expect(sanitizedTextOnce).toContain(
      'href="https://fixture.example/post-large"',
    );
    expect(sanitizedTextOnce).toContain('>marker-large</a>');
    expect(sanitizedTextOnce).not.toContain('data-image-link');
    expect(renderedTextTwice).toBe(sanitizedTextOnce);
    expect(sanitizeTextMs).toBeLessThan(150);
    expect(renderTextMs).toBeLessThan(150);

    const tSanitizeImgStart = performance.now();
    const sanitizedImgOnce = sanitizeHtml(standaloneImageAnchor40k);
    const sanitizedImgTwice = sanitizeHtml(sanitizedImgOnce);
    const sanitizeImgMs = performance.now() - tSanitizeImgStart;

    expect(sanitizedImgOnce).toContain('aria-label="Diagram"');
    expect(sanitizedImgOnce).toContain('data-image-link="true"');
    expect(sanitizedImgTwice).toBe(sanitizedImgOnce);
    expect(sanitizeImgMs).toBeLessThan(150);

    const sanitizedAuthored = sanitizeHtml(authoredAriaAnchor40k);
    expect(sanitizedAuthored).toContain('aria-label="Custom label"');
    expect(sanitizedAuthored).toContain('data-image-link="true"');
    expect(sanitizeHtml(sanitizedAuthored)).toBe(sanitizedAuthored);

    const sanitizedNonWeb = sanitizeHtml(nonImageSchemeAnchors40k);
    expect(sanitizedNonWeb).not.toContain('data-image-link');
    expect(sanitizedNonWeb).toContain('aria-label="Jump"');
    expect(sanitizedNonWeb).toContain('aria-label="Mail"');
    expect(sanitizedNonWeb).toContain('aria-label="Call"');
    expect(sanitizeHtml(sanitizedNonWeb)).toBe(sanitizedNonWeb);

    const tStripSmallStart = performance.now();
    const strippedSmall = stripHtmlToText(unclosedLt10k);
    const stripSmallMs = performance.now() - tStripSmallStart;

    const tStripLargeStart = performance.now();
    const strippedLarge = stripHtmlToText(unclosedLt40k);
    const stripLargeMs = performance.now() - tStripLargeStart;

    expect(strippedSmall).toBe(unclosedLt10k);
    expect(strippedLarge).toBe(unclosedLt40k);
    expect(stripHtmlToText(`<p>Alpha</p>   \n\t  ${unclosedLt40k}`)).toBe(
      `Alpha ${unclosedLt40k}`,
    );
    expect(stripLargeMs).toBeLessThan(100);
    expect(stripLargeMs).toBeLessThan(Math.max(stripSmallMs, 5) * 8);

    const tHtmlLtStart = performance.now();
    const sanitizedLt = sanitizeHtml(`<p>${unclosedLt40k}</p>`);
    const renderedLt = renderContent(`<p>${unclosedLt40k}</p>`);
    const htmlLtMs = performance.now() - tHtmlLtStart;

    expect(sanitizedLt).toBe(`<p>${'&lt;'.repeat(40_000)}</p>`);
    expect(renderedLt).toBe(sanitizedLt);
    expect(htmlLtMs).toBeLessThan(200);

    const nextWithIds = `<h2 id="user-content-sec">Heading</h2><p>Body   text</p>${unclosedLt40k}`;
    const prevWithoutIds = `<h2>Heading</h2><p>Body text</p>${unclosedLt40k}`;
    expect(restoresUserContentIds(nextWithIds, prevWithoutIds)).toBe(true);
  });

  it('scales linearly across POST /api/feeds and keeps GET /login responsive during OPML background polling on 40k-45k space <a> attributes', async () => {
    const buildRssXml = (slug: string, spaceCount: number, marker: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">` +
      `<channel><title>Fixture ${slug}</title><link>https://fixture.example/${slug}</link>` +
      `<item><guid>guid-${slug}</guid><title>Post ${slug}</title>` +
      `<link>https://fixture.example/post-${slug}</link>` +
      `<content:encoded><![CDATA[<p><a href="https://fixture.example/post-${slug}" title="${' '.repeat(spaceCount)}">${marker}</a></p>]]></content:encoded>` +
      `</item></channel></rss>`;

    const feedFixtures: Record<string, string> = {
      'https://fixture.example/warmup.xml': buildRssXml(
        'warmup',
        1_000,
        'marker-warmup',
      ),
      'https://fixture.example/small.xml': buildRssXml(
        'small',
        10_000,
        'marker-small',
      ),
      'https://fixture.example/large.xml': buildRssXml(
        'large',
        40_000,
        'marker-large',
      ),
      'https://fixture.example/opml-poll.xml': buildRssXml(
        'large',
        45_000,
        'marker-opml-poll',
      ),
    };

    const testDb = createTestDb('feed-me-maybe-format-redos-');
    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const href =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const xml = feedFixtures[href];
        if (!xml) {
          return new Response('Not found', { status: 404 });
        }
        return new Response(xml, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
        });
      }),
    );

    const { POST: postFeeds } = await import('../../routes/api/feeds/+server');
    const { load: loadLogin } = await import('../../routes/login/+page.server');
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    const { importOpml } = await import('#lib/server/opml.ts');
    const { pollFeeds, stopPolling } = await import('#lib/server/poller.ts');

    try {
      clearFeedPreviewCache();

      const server = http.createServer((req, res) => {
        void (async () => {
          const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (req.method === 'GET' && reqUrl.pathname === '/login') {
            const data = await loadLogin({
              cookies: { get: () => undefined, set: () => undefined },
              url: reqUrl,
              request: new Request(reqUrl),
            } as unknown as Parameters<typeof loadLogin>[0]);
            const rendered = render(LoginPage, {
              props: { data: data as never, form: null },
            });
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(rendered.body);
            return;
          }

          if (req.method === 'POST' && reqUrl.pathname === '/api/feeds') {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(Buffer.from(chunk as Uint8Array));
            }
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const response = await postFeeds({
              locals: { sessionId: 'sess-redos' },
              request: new Request('http://127.0.0.1/api/feeds', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: rawBody,
              }),
            } as unknown as Parameters<typeof postFeeds>[0]);
            const responseText = await response.text();
            res.writeHead(response.status, {
              'content-type':
                response.headers.get('content-type') || 'application/json',
            });
            res.end(responseText);
            return;
          }

          res.writeHead(404);
          res.end();
        })().catch((err) => {
          res.writeHead(500);
          res.end(String(err));
        });
      });

      await new Promise<void>((resolveServer) => {
        server.listen(0, '127.0.0.1', () => resolveServer());
      });

      try {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;

        const postFeedRequest = (feedUrl: string) =>
          new Promise<{ statusCode?: number; elapsed: number; body: string }>(
            (resolveReq, rejectReq) => {
              const payload = JSON.stringify({ url: feedUrl });
              const startedAt = performance.now();
              const req = http.request(
                `http://127.0.0.1:${port}/api/feeds`,
                {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload),
                  },
                },
                (res) => {
                  const chunks: Buffer[] = [];
                  res.on('data', (chunk: Buffer) => chunks.push(chunk));
                  res.on('end', () => {
                    resolveReq({
                      statusCode: res.statusCode,
                      elapsed: performance.now() - startedAt,
                      body: Buffer.concat(chunks).toString('utf8'),
                    });
                  });
                },
              );
              req.on('error', rejectReq);
              req.end(payload);
            },
          );

        const getLoginRequest = () =>
          new Promise<{ statusCode?: number; elapsed: number; body: string }>(
            (resolveReq, rejectReq) => {
              const startedAt = performance.now();
              const req = http.get(`http://127.0.0.1:${port}/login`, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                  resolveReq({
                    statusCode: res.statusCode,
                    elapsed: performance.now() - startedAt,
                    body: Buffer.concat(chunks).toString('utf8'),
                  });
                });
              });
              req.on('error', rejectReq);
            },
          );

        // Warm up server routes and SSR pipeline
        const warmupRun = await postFeedRequest(
          'https://fixture.example/warmup.xml',
        );
        expect(warmupRun.statusCode).toBe(201);
        const warmupLogin = await getLoginRequest();
        expect(warmupLogin.statusCode).toBe(200);

        const smallRun = await postFeedRequest(
          'https://fixture.example/small.xml',
        );
        const largeRun = await postFeedRequest(
          'https://fixture.example/large.xml',
        );

        expect(smallRun.statusCode).toBe(201);
        expect(largeRun.statusCode).toBe(201);

        const scalingRatio = largeRun.elapsed / Math.max(smallRun.elapsed, 1);

        const opmlSummary = importOpml(
          `<?xml version="1.0" encoding="UTF-8"?>` +
            `<opml version="2.0"><body>` +
            `<outline text="OPML Poll Fixture" type="rss" xmlUrl="https://fixture.example/opml-poll.xml" />` +
            `</body></opml>`,
        );
        expect(opmlSummary.added).toBe(1);

        const [pollResult, pollLogin] = await Promise.all([
          pollFeeds(Date.now() + 60 * 60_000),
          getLoginRequest(),
        ]);
        const pollLoginMs = pollLogin.elapsed;

        expect(pollLogin.statusCode).toBe(200);
        expect(pollLogin.body).toContain('Feed Me');
        expect(pollResult.due).toBeGreaterThanOrEqual(1);

        const storedContents = testDb.db
          .prepare('SELECT content FROM articles')
          .all() as Array<{ content: string }>;
        expect(
          storedContents.some((row) => row.content.includes('marker-small')),
        ).toBe(true);
        expect(
          storedContents.some((row) => row.content.includes('marker-large')),
        ).toBe(true);
        expect(
          storedContents.some((row) =>
            row.content.includes('marker-opml-poll'),
          ),
        ).toBe(true);

        expect(
          (scalingRatio < 6.0 || largeRun.elapsed < 200) &&
            largeRun.elapsed < 400 &&
            pollLoginMs < 400,
        ).toBe(true);
      } finally {
        await new Promise<void>((resolveClose, rejectClose) => {
          server.close((err) => (err ? rejectClose(err) : resolveClose()));
        });
      }
    } finally {
      stopPolling();
      clearFeedPreviewCache();
      dnsSpy.mockRestore();
      vi.unstubAllGlobals();
      testDb.cleanup();
    }
  });

  it('guards against DOM clobbering of main-content, app-sidebar, and window properties and drops invalid IDs', () => {
    const html = sanitizeHtml(
      '<div id="main-content">a</div><p id="app-sidebar">b</p><a id="location" href="https://example.com">c</a><span id="document">d</span><p id="bad space">e</p><p id="user-content-">f</p><p id="../escape">g</p><a href="#">empty</a><a href="#bad space">broken</a>',
    );

    expect(html).not.toContain('id="main-content"');
    expect(html).not.toContain('id="app-sidebar"');
    expect(html).not.toContain('id="location"');
    expect(html).not.toContain('id="document"');
    expect(html).toContain('<div id="user-content-main-content">a</div>');
    expect(html).toContain('<p id="user-content-app-sidebar">b</p>');
    expect(html).toContain(
      '<a id="user-content-location" href="https://example.com" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">c</a>',
    );
    expect(html).toContain('<span id="user-content-document">d</span>');
    expect(html).toContain('<p>e</p>');
    expect(html).toContain('<p>f</p>');
    expect(html).toContain('<p>g</p>');
    expect(html).toContain('<a>empty</a>');
    expect(html).toContain('<a>broken</a>');
  });

  it('removes executable markup and unsafe URL protocols', () => {
    const html = renderContent(
      '<p onclick="alert(1)">Safe</p><script>alert(1)</script><img src="javascript:alert(1)" onerror="alert(1)"><a href="javascript:alert(1)">bad</a><strong>kept</strong>',
    );

    expect(html).toContain('<p>Safe</p>');
    expect(html).toContain('<strong>kept</strong>');
    expect(html).not.toMatch(/script|onclick|onerror|javascript:/i);
  });

  it('sanitizes AI and comment markdown before it reaches an HTML sink', () => {
    const html = formatContent(
      '[bad](javascript:alert(1))\n\n<img src="data:text/html,<script>alert(1)</script>">',
    );

    expect(html).not.toMatch(/javascript:|data:|script/i);
  });

  it('resolves relative links, images, protocol-relative URLs, lazy attributes, and picture/srcset against baseUrl', () => {
    const html = renderContent(
      '<p><a href="post/1">Read</a></p><picture><source data-srcset="/img/hero-400.webp 400w, //cdn.example.com/hero-800.webp 800w" media="(min-width: 600px)" type="image/webp"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" data-src="/img/hero.jpg" srcset="javascript:alert(1) 1x, img/small.jpg 400w" sizes="100vw" alt="Hero"></picture><img data-lazy-src="//cdn.example.com/lazy.png">',
      'https://example.com/blog/index.html',
    );

    expect(html).toContain('href="https://example.com/blog/post/1"');
    expect(html).toContain('<picture>');
    expect(html).toContain('<source ');
    expect(html).toContain(
      'srcset="https://example.com/img/hero-400.webp 400w, https://cdn.example.com/hero-800.webp 800w"',
    );
    expect(html).toContain('media="(min-width: 600px)"');
    expect(html).toContain('type="image/webp"');
    expect(html).toContain('src="https://example.com/img/hero.jpg"');
    expect(html).toContain(
      'srcset="https://example.com/blog/img/small.jpg 400w"',
    );
    expect(html).toContain('sizes="100vw"');
    expect(html).toContain('src="https://cdn.example.com/lazy.png"');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:image/gif');

    const protoRelativeNoBase = renderContent(
      '<img src="//cdn.example.com/pic.jpg">',
    );
    expect(protoRelativeNoBase).toContain(
      'src="https://cdn.example.com/pic.jpg"',
    );

    const md = formatContent('[Post](post/2)', 'https://example.com/blog/');
    expect(md).toContain('href="https://example.com/blog/post/2"');
  });

  it('normalizes relative and absolute same-article #fragment links against baseUrl without target="_blank"', () => {
    const baseUrl = 'https://publisher.example.com/essays/deep-dive';

    expect(extractSameDocumentFragment('/essays/deep-dive#fn2', baseUrl)).toBe(
      'fn2',
    );
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/essays/deep-dive#fn2',
        `${baseUrl}#intro`,
      ),
    ).toBe('fn2');
    expect(
      extractSameDocumentFragment(
        '//publisher.example.com/essays/deep-dive#fn%3A2',
        baseUrl,
      ),
    ).toBe('fn%3A2');
    expect(
      extractSameDocumentFragment('/essays/other-essay#fn2', baseUrl),
    ).toBeNull();
    expect(
      extractSameDocumentFragment('/essays/deep-dive?page=2#fn2', baseUrl),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://other.example.com/essays/deep-dive#fn2',
        baseUrl,
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/essays/deep-dive',
        baseUrl,
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment('javascript:alert(1)#fn2', 'about:blank'),
    ).toBeNull();

    expect(normalizeFragmentHref('/essays/deep-dive#fn2', baseUrl)).toBe(
      '#user-content-fn2',
    );
    expect(
      normalizeFragmentHref(
        'https://publisher.example.com/essays/deep-dive#user-content-fn2',
        baseUrl,
      ),
    ).toBe('#user-content-fn2');

    const html = renderContent(
      [
        '<p>Citations <sup id="fnref2"><a href="/essays/deep-dive#fn2">[2]</a></sup> and <a href="https://publisher.example.com/essays/deep-dive#fn3">[3]</a>.</p>',
        '<p>External <a href="/essays/other#fn2">other path</a>, <a href="/essays/deep-dive?view=print#fn2">other query</a>, <a href="https://elsewhere.example.org/essays/deep-dive#fn2">other origin</a>, <a href="https://publisher.example.com/essays/deep-dive">canonical self</a>.</p>',
        '<ol><li id="fn2">Second <a href="https://publisher.example.com/essays/deep-dive#fnref2">↩</a></li><li id="fn3">Third</li></ol>',
      ].join(''),
      baseUrl,
    );

    expect(html).toContain('<a href="#user-content-fn2">[2]</a>');
    expect(html).toContain('<a href="#user-content-fn3">[3]</a>');
    expect(html).toContain('<a href="#user-content-fnref2">↩</a>');
    expect(html).not.toContain('href="#user-content-fn2" target="_blank"');
    expect(html).toContain(
      '<a href="https://publisher.example.com/essays/other#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">other path</a>',
    );
    expect(html).toContain(
      '<a href="https://publisher.example.com/essays/deep-dive?view=print#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">other query</a>',
    );
    expect(html).toContain(
      '<a href="https://elsewhere.example.org/essays/deep-dive#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">other origin</a>',
    );
    expect(html).toContain(
      '<a href="https://publisher.example.com/essays/deep-dive" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">canonical self</a>',
    );

    const md = formatContent(
      'See [fn2](/essays/deep-dive#fn2), [fn3](https://publisher.example.com/essays/deep-dive#fn3), and [other](/essays/other#fn2).',
      baseUrl,
    );
    expect(md).toContain('<a href="#user-content-fn2">fn2</a>');
    expect(md).toContain('<a href="#user-content-fn3">fn3</a>');
    expect(md).toContain(
      '<a href="https://publisher.example.com/essays/other#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">other</a>',
    );
  });

  it('matches canonical scheme, www, trailing slash, tracking params, and archive alternateSameDocUrl without treating %2F as /', () => {
    const baseUrl =
      'https://publisher.example.com/essays/deep-dive/?utm_source=rss&utm_medium=feed';

    expect(
      extractSameDocumentFragment(
        'http://www.publisher.example.com/essays/deep-dive#fn1',
        baseUrl,
      ),
    ).toBe('fn1');
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/essays/deep-dive?fbclid=abc123&ref=rss#fn1',
        baseUrl,
      ),
    ).toBe('fn1');

    // Non-delimiter percent encodings (e.g. UTF-8 characters) normalize across forms
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/essays/caf%C3%A9#fn1',
        'https://publisher.example.com/essays/café',
      ),
    ).toBe('fn1');

    // Encoded path delimiters (%2F / %2f) must NEVER be treated as raw '/' or collide with %252F
    expect(normalizeComparablePathname('/posts/a%2Fb/')).toBe('/posts/a%2Fb');
    expect(normalizeComparablePathname('/posts/a%2fb')).toBe('/posts/a%2Fb');
    expect(normalizeComparablePathname('/posts/a%252Fb')).toBe(
      '/posts/a%252Fb',
    );
    expect(normalizeComparablePathname('/posts/a/b')).toBe('/posts/a/b');
    expect(normalizeComparablePathname('/%2F')).toBe('/%2F');
    expect(normalizeComparablePathname('//')).toBe('/');
    expect(normalizeComparablePathname('/posts/notes%2F')).toBe(
      '/posts/notes%2F',
    );
    expect(normalizeComparablePathname('/posts/notes/')).toBe('/posts/notes');

    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/posts/a%2Fb#fn1',
        'https://publisher.example.com/posts/a/b',
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/posts/a%252Fb#fn1',
        'https://publisher.example.com/posts/a%2Fb',
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/posts/a/b#fn1',
        'https://publisher.example.com/posts/a%2Fb',
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/posts/notes%2F#fn1',
        'https://publisher.example.com/posts/notes/',
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/posts/notes%2F#fn1',
        'https://publisher.example.com/posts/notes',
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://publisher.example.com/posts/a%2fb#fn1',
        'https://publisher.example.com/posts/a%2Fb',
      ),
    ).toBe('fn1');

    // Archive snapshots: explicit archive self-links match alternateSameDocUrl,
    // while relative links resolve against canonical baseUrl rather than archive root.
    const archiveUrl = 'https://archive.is/abc12';
    const canonicalArticleUrl =
      'https://publisher.example.com/essays/deep-dive';
    expect(
      normalizeFragmentHref(
        'https://archive.is/abc12#fn4',
        canonicalArticleUrl,
        archiveUrl,
      ),
    ).toBe('#user-content-fn4');
    expect(
      normalizeFragmentHref('/abc12#fn4', canonicalArticleUrl, archiveUrl),
    ).toBeUndefined();

    const rendered = renderContent(
      '<p><a href="https://archive.is/abc12#fn4">[4]</a> <a href="https://publisher.example.com/essays%2Fdeep-dive#fn4">encoded</a></p>',
      canonicalArticleUrl,
      archiveUrl,
    );
    expect(rendered).toContain('<a href="#user-content-fn4">[4]</a>');
    expect(rendered).toContain(
      '<a href="https://publisher.example.com/essays%2Fdeep-dive#fn4" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">encoded</a>',
    );
  });

  it('strips closed and repeated unclosed DOCTYPE declarations and subsets in bounded linear time', () => {
    expect(sanitizeHtml('<!DOCTYPE html><p>Standard document</p>')).toBe(
      '<p>Standard document</p>',
    );
    expect(
      sanitizeHtml(
        '<!doctype html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><p>Legacy document</p><!DOCTYPE html',
      ),
    ).toBe('<p>Legacy document</p>');
    expect(
      sanitizeHtml(
        '<!DOCTYPE html [ <!ENTITY cmp "a > b"> <!-- ] > --> ]><p>Subset document</p>',
      ),
    ).toBe('<p>Subset document</p>');
    expect(
      sanitizeHtml(
        '<p>Before unclosed subset</p><!DOCTYPE html [ <!ENTITY cmp "a > b"> <p>Dropped tail</p>',
      ),
    ).toBe('<p>Before unclosed subset</p>');

    const smallHtml = '<p>Small marker check</p>' + '<!DOCTYPE '.repeat(3000);
    const largeHtml = '<p>Large marker check</p>' + '<!DOCTYPE '.repeat(12000);
    const subsetHtml =
      '<p>Subset marker check</p>' +
      '<!DOCTYPE html [ <!ENTITY x "a > b"> '.repeat(4000);

    expect(sanitizeHtml(smallHtml)).toBe('<p>Small marker check</p>');

    const start = performance.now();
    const sanitizedLarge = sanitizeHtml(largeHtml);
    const sanitizedSubset = sanitizeHtml(subsetHtml);
    const elapsedMs = performance.now() - start;

    expect(sanitizedLarge).toBe('<p>Large marker check</p>');
    expect(sanitizedSubset).toBe('<p>Subset marker check</p>');
    expect(elapsedMs).toBeLessThan(50);
  });

  it('keeps the first duplicate attribute, decodes entities once, and exports shared HTML scanners', () => {
    const html = sanitizeHtml(
      '<p><a href="https://first.example/path?a=1&amp;b=2&amp;amp;c=3" href="https://second.example/override" title="2 &gt; 1" title="ignored">Compare</a></p>',
    );

    expect(html).toBe(
      '<p><a href="https://first.example/path?a=1&amp;b=2&amp;amp;c=3" title="2 &gt; 1" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Compare</a></p>',
    );

    expect(escapeHtmlAttribute('a & "b" <c>')).toBe(
      'a &amp; &quot;b&quot; &lt;c&gt;',
    );
    expect(decodeHtmlEntities('&amp;lt;x&amp;gt; &#8212; &apos;ok&apos;')).toBe(
      "&lt;x&gt; — 'ok'",
    );
    expect(
      parseOpeningTagAttributes(
        ' href="https://a.example/?x=1&amp;y=2" HREF="https://b.example" data-cmp="2 > 1" disabled / ',
      ),
    ).toEqual({
      href: 'https://a.example/?x=1&y=2',
      'data-cmp': '2 > 1',
      disabled: '',
    });

    const prologDoc =
      '\uFEFF <!-- pre --> <?pi test?> <!DOCTYPE html [ <!ENTITY n "x > y"> ]> <html data-cmp="1 > 0">';
    const rootStart = skipHtmlProlog(prologDoc);
    expect(prologDoc.slice(rootStart)).toBe('<html data-cmp="1 > 0">');
    expect(findDoctypeEnd('<!DOCTYPE html [ <!ENTITY n "x > y"> ]>', 9)).toBe(
      38,
    );
    expect(findTagEnd('<meta content="a > b">', 5)).toBe(21);
    expect(findTagEnd('<meta content="unclosed><meta>', 5)).toBe(-1);
    expect(
      findTagEnd('<meta content="unclosed><meta content="ok">', 5, {
        recoverUnclosedQuotes: true,
      }),
    ).toBe(23);
  });

  it('handles mismatched closing tags and interleaved tags with balanced output', () => {
    expect(sanitizeHtml('<p>Alpha</u></div></span></br></img>Beta</p>')).toBe(
      '<p>AlphaBeta</p>',
    );

    expect(sanitizeHtml('<p><b><i>bold-italic</b> trailing</i></p>')).toBe(
      '<p><b><i>bold-italic</i></b> trailing</p>',
    );

    expect(sanitizeHtml('<div><div>inner</div>outer</div></div>')).toBe(
      '<div><div>inner</div>outer</div>',
    );
  });

  it('caps openStack at MAX_OPEN_TAG_DEPTH while preserving inner text, void elements, and subsequent tags', () => {
    const voidPrefix = '<br><hr><img src="https://example.com/lead.png">';
    const deepInput =
      voidPrefix +
      '<div>'.repeat(MAX_OPEN_TAG_DEPTH + 40) +
      '<span>Kept text<br><img src="https://example.com/inner.png" alt="Inner"></span>' +
      '</div>'.repeat(MAX_OPEN_TAG_DEPTH + 40) +
      '<p>After deep tree</p>';

    const sanitized = sanitizeHtml(deepInput);

    expect((sanitized.match(/<div>/g) ?? []).length).toBe(MAX_OPEN_TAG_DEPTH);
    expect((sanitized.match(/<\/div>/g) ?? []).length).toBe(MAX_OPEN_TAG_DEPTH);
    expect(sanitized).not.toContain('<span>');
    expect(sanitized).not.toContain('</span>');
    expect(sanitized).toContain(
      'Kept text<br /><img src="https://example.com/inner.png" alt="Inner" referrerpolicy="no-referrer" />',
    );
    expect(sanitized).toContain('<p>After deep tree</p>');
  });

  it('tracks nested, interleaved, self-closing, and high-depth NON_TEXT_TAGS accurately', () => {
    expect(
      sanitizeHtml(
        '<p>before<svg />middle<svg><math />hidden 1<svg>hidden 2</svg>hidden 3</svg>after</p>',
      ),
    ).toBe('<p>beforemiddleafter</p>');

    expect(
      sanitizeHtml(
        '<p>start<svg><style>.x{color:red}</math>still hidden</svg>kept</style>end</p>',
      ),
    ).toBe('<p>startkeptend</p>');

    const highDepthNonText =
      '<div>'.repeat(MAX_OPEN_TAG_DEPTH + 10) +
      'safe<script>alert(1)</script><style>body{display:none}</style><svg>unclosed secret' +
      '</div>'.repeat(MAX_OPEN_TAG_DEPTH + 10);
    const sanitizedHighDepth = sanitizeHtml(highDepthNonText);

    expect(sanitizedHighDepth).toBe(
      '<div>'.repeat(MAX_OPEN_TAG_DEPTH) +
        'safe' +
        '</div>'.repeat(MAX_OPEN_TAG_DEPTH),
    );
    expect(sanitizedHighDepth).not.toMatch(/alert|display:none|secret/);
  });

  it('processes large mismatched openStack and nonTextStack payloads in linear time', () => {
    const baselineBody = '<p>Baseline marker check</p>';
    const warmup2Body =
      '<p>Baseline marker check</p>' + '<b>'.repeat(200) + '</u>'.repeat(200);
    const smallBody =
      '<p>Small marker check</p>' + '<b>'.repeat(4000) + '</u>'.repeat(4000);
    const largeBody =
      '<p>Large marker check</p>' + '<b>'.repeat(16000) + '</u>'.repeat(16000);
    const polledContentHtml =
      '<p>Polled marker check</p>' +
      '<svg>'.repeat(16000) +
      '</math>'.repeat(16000);

    sanitizeHtml(warmup2Body);
    sanitizeHtml(smallBody);

    const measureMedianMs = (payload: string, runs = 5): [number, string] => {
      const samples: number[] = [];
      let result = '';
      for (let r = 0; r < runs; r++) {
        const start = performance.now();
        result = sanitizeHtml(payload);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return [samples[Math.floor(samples.length / 2)], result];
    };

    const [baselineMs] = measureMedianMs(baselineBody);
    const [smallMs, smallOut] = measureMedianMs(smallBody);
    const [largeMs, largeOut] = measureMedianMs(largeBody);
    const [polledMs, polledOut] = measureMedianMs(polledContentHtml);

    const netSmall = Math.max(1, smallMs - baselineMs);
    const netLarge = Math.max(1, largeMs - baselineMs);
    const scalingRatio = netLarge / netSmall;

    expect(smallOut).toContain('<p>Small marker check</p>');
    expect((smallOut.match(/<b>/g) ?? []).length).toBe(MAX_OPEN_TAG_DEPTH);
    expect((smallOut.match(/<\/b>/g) ?? []).length).toBe(MAX_OPEN_TAG_DEPTH);
    expect(largeOut).toContain('<p>Large marker check</p>');
    expect((largeOut.match(/<b>/g) ?? []).length).toBe(MAX_OPEN_TAG_DEPTH);
    expect((largeOut.match(/<\/b>/g) ?? []).length).toBe(MAX_OPEN_TAG_DEPTH);
    expect(polledOut).toBe('<p>Polled marker check</p>');

    expect(largeMs).toBeLessThan(1000);
    expect(polledMs).toBeLessThan(1000);
    expect(scalingRatio).toBeLessThan(10.0);
  });
});

describe('reader prose styles, heading outline extraction, and [ shortcut guards', () => {
  it('styles .prose-glass tables, resets pre code pills, and offsets [id] scroll targets in app.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    expect(css).toMatch(
      /\.prose-glass table\s*\{[^}]*border-collapse:\s*collapse/s,
    );
    expect(css).toMatch(/\.prose-glass table\s*\{[^}]*overflow-x:\s*auto/s);
    expect(css).toMatch(
      /\.prose-glass th,\s*\.prose-glass td\s*\{[^}]*padding:\s*0\.625rem 0\.875rem/s,
    );
    expect(css).toMatch(/\.prose-glass th\s*\{[^}]*font-weight:\s*600/s);
    expect(css).toMatch(
      /\.prose-glass pre code\s*\{[^}]*background:\s*transparent[^}]*padding:\s*0[^}]*border-radius:\s*0[^}]*font-size:\s*inherit/s,
    );
    expect(css).toMatch(/\.prose-glass \[id\]\s*\{[^}]*scroll-margin-top:/s);
  });

  it('styles bare mark and source badge mark elements with OKLCH theme tokens in app.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    expect(css).toMatch(/--fmm-mark-bg:\s*color-mix\(\s*in oklch,/s);
    expect(css).toMatch(/--fmm-mark-fg:\s*color-mix\(\s*in oklch,/s);
    expect(css).toMatch(
      /\nmark\s*\{[^}]*background-color:\s*var\(--fmm-mark-bg\)[^}]*padding:[^;}]+[^}]*color:\s*var\(--fmm-mark-fg\)/s,
    );
    expect(css).toMatch(
      /\.article-source-badge mark\s*\{[^}]*background-color:\s*var\(--fmm-mark-badge-bg\)[^}]*color:\s*var\(--fmm-mark-badge-fg\)/s,
    );
    expect(css).not.toContain('rgb(255, 255, 0)');
  });

  it('omits dead classes and shadowed declarations while keeping mobile border-color in app.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    expect(css).not.toContain('.glass-header');
    expect(css).not.toContain('.hero-image');
    expect(css).not.toContain('.step-dot');
    expect(css).not.toContain('background-image: none');

    expect(css).toMatch(/^\.glass-card\s*\{\s*background-color:/m);
    expect(css).toMatch(/^\.glass-sidebar\s*\{\s*background-color:/m);
    expect(css).toMatch(/^\.stat-card\s*\{\s*background-color:/m);

    expect(css).toMatch(
      /@media \(pointer: coarse\), \(max-width: 1024px\)\s*\{[\s\S]*?\.glass-card,\s*\.glass-sidebar\s*\{\s*background-color:\s*var\(--fmm-surface\);\s*border-color:\s*var\(--fmm-rule\);\s*\}/,
    );

    const aiSettingsSource = readFileSync(
      resolve(process.cwd(), 'src/routes/settings/ai/+page.svelte'),
      'utf8',
    );
    expect(aiSettingsSource).not.toContain('<style>');
    expect(aiSettingsSource).not.toContain('rgba(var(--color-primary-500)');
  });

  it('extracts h1-h4 headings, assigns missing user-content- IDs, and deduplicates repeated slugs', () => {
    const { document } = parseHTML(
      '<div id="article"><h2>Overview</h2><h3>   </h3><h3 id="user-content-architecture">Architecture</h3><h2>Overview</h2><h4>Deep Dive!</h4><h5>Ignored h5</h5><p id="user-content-deep-dive-2">Existing anchor</p><h4>Deep Dive!</h4></div>',
    );
    const container = document.getElementById('article');
    const headings = extractArticleHeadings(container);

    expect(headings).toEqual([
      { id: 'user-content-overview', text: 'Overview', level: 2 },
      { id: 'user-content-architecture', text: 'Architecture', level: 3 },
      { id: 'user-content-overview-2', text: 'Overview', level: 2 },
      { id: 'user-content-deep-dive', text: 'Deep Dive!', level: 4 },
      { id: 'user-content-deep-dive-3', text: 'Deep Dive!', level: 4 },
    ]);

    // Re-running against the same DOM stays idempotent.
    expect(extractArticleHeadings(container)).toEqual(headings);
  });

  it('enforces single-key, mode, heading count, modal, and input guards on the [ outline shortcut', () => {
    const { document } = parseHTML(
      '<div><p id="prose">Text</p><input id="field" /><div role="dialog"><button id="dialog-btn">Close</button></div></div>',
    );
    const proseEl = document.getElementById('prose')!;
    const inputEl = document.getElementById('field')!;
    const dialogBtn = document.getElementById('dialog-btn')!;

    const baseEvent = {
      key: '[',
      defaultPrevented: false,
      repeat: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      target: proseEl as unknown as EventTarget,
    };
    const baseContext = {
      singleKeyShortcutsEnabled: true,
      lightboxOpen: false,
      isReaderMode: true,
      headingCount: 3,
      hasOpenModal: false,
    };

    expect(shouldToggleReaderOutline(baseEvent, baseContext)).toBe(true);
    expect(
      shouldToggleReaderOutline(baseEvent, { ...baseContext, headingCount: 1 }),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline(baseEvent, {
        ...baseContext,
        isReaderMode: false,
      }),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline(baseEvent, {
        ...baseContext,
        lightboxOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline(baseEvent, {
        ...baseContext,
        singleKeyShortcutsEnabled: false,
      }),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline(baseEvent, {
        ...baseContext,
        hasOpenModal: true,
      }),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline({ ...baseEvent, ctrlKey: true }, baseContext),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline({ ...baseEvent, repeat: true }, baseContext),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline(
        { ...baseEvent, target: inputEl as unknown as EventTarget },
        baseContext,
      ),
    ).toBe(false);
    expect(
      shouldToggleReaderOutline(
        { ...baseEvent, target: dialogBtn as unknown as EventTarget },
        baseContext,
      ),
    ).toBe(false);
  });

  it('preserves native Tab order on focusable anchor targets while making headings and list items focusable', () => {
    const { document } = parseHTML(
      '<article id="reader"><p><a id="user-content-fnref1" href="#user-content-fn1">[1]</a></p><details><summary id="user-content-summary">Details</summary><pre id="user-content-code" tabindex="0"><code>const x = 1;</code></pre></details><button id="user-content-fig" type="button">Figure</button><h2 id="user-content-intro">Introduction</h2><ol><li id="user-content-fn1">Footnote <a href="#user-content-fnref1">↩</a></li></ol></article>',
    );
    const reader = document.getElementById('reader')!;
    const linkTarget = document.getElementById('user-content-fnref1')!;
    const summaryTarget = document.getElementById('user-content-summary')!;
    const preTarget = document.getElementById('user-content-code')!;
    const buttonTarget = document.getElementById('user-content-fig')!;
    const headingTarget = document.getElementById('user-content-intro')!;
    const listItemTarget = document.getElementById('user-content-fn1')!;

    expect(resolveReaderAnchorFocusTarget(linkTarget, reader)).toBe(linkTarget);
    expect(linkTarget.hasAttribute('tabindex')).toBe(false);

    expect(resolveReaderAnchorFocusTarget(summaryTarget, reader)).toBe(
      summaryTarget,
    );
    expect(summaryTarget.hasAttribute('tabindex')).toBe(false);

    expect(resolveReaderAnchorFocusTarget(preTarget, reader)).toBe(preTarget);
    expect(preTarget.getAttribute('tabindex')).toBe('0');

    expect(resolveReaderAnchorFocusTarget(buttonTarget, reader)).toBe(
      buttonTarget,
    );
    expect(buttonTarget.hasAttribute('tabindex')).toBe(false);

    expect(resolveReaderAnchorFocusTarget(headingTarget, reader)).toBe(
      headingTarget,
    );
    expect(headingTarget.getAttribute('tabindex')).toBe('-1');

    expect(resolveReaderAnchorFocusTarget(listItemTarget, reader)).toBe(
      listItemTarget,
    );
    expect(listItemTarget.getAttribute('tabindex')).toBe('-1');
  });

  it('sanitizes legacy <a name> anchors without target="_blank" and resolves empty anchors to visible targets', () => {
    const sanitized = sanitizeHtml(
      '<p>Claim<a name="fnref1"></a><a href="#fn1">[1]</a></p><h2><a name="inside-heading"></a>Inside Heading</h2><a name="before-heading"></a><h3>Sibling Heading</h3><details><summary><a name="inside-summary"></a>More info</summary><p><a name="parent-block"></a>Standalone paragraph body.</p></details><ol><li><a name="fn1"></a>Source details <a href="#fnref1">↩</a></li></ol>',
    );

    expect(sanitized).toContain('<a id="user-content-fnref1"></a>');
    expect(sanitized).toContain('<a id="user-content-inside-heading"></a>');
    expect(sanitized).toContain('<a id="user-content-before-heading"></a>');
    expect(sanitized).toContain('<a id="user-content-inside-summary"></a>');
    expect(sanitized).toContain('<a id="user-content-parent-block"></a>');
    expect(sanitized).toContain('<a id="user-content-fn1"></a>');
    expect(sanitized).not.toContain('target="_blank"');
    expect(sanitized).not.toContain('rel="noopener noreferrer"');

    const { document } = parseHTML(
      `<article id="reader">${sanitized}</article>`,
    );
    const reader = document.getElementById('reader')!;

    const fnRefResolved = resolveReaderAnchorFocusTarget(
      document.getElementById('user-content-fnref1'),
      reader,
    );
    expect(fnRefResolved?.tagName).toBe('A');
    expect(fnRefResolved?.getAttribute('href')).toBe('#user-content-fn1');
    expect(fnRefResolved?.hasAttribute('tabindex')).toBe(false);

    const fnBackResolved = resolveReaderAnchorFocusTarget(
      document.getElementById('user-content-fn1'),
      reader,
    );
    expect(fnBackResolved?.tagName).toBe('A');
    expect(fnBackResolved?.getAttribute('href')).toBe('#user-content-fnref1');
    expect(fnBackResolved?.hasAttribute('tabindex')).toBe(false);

    const insideHeadingResolved = resolveReaderAnchorFocusTarget(
      document.getElementById('user-content-inside-heading'),
      reader,
    );
    expect(insideHeadingResolved?.tagName).toBe('H2');
    expect(insideHeadingResolved?.getAttribute('tabindex')).toBe('-1');

    const beforeHeadingResolved = resolveReaderAnchorFocusTarget(
      document.getElementById('user-content-before-heading'),
      reader,
    );
    expect(beforeHeadingResolved?.tagName).toBe('H3');
    expect(beforeHeadingResolved?.getAttribute('tabindex')).toBe('-1');

    const summaryResolved = resolveReaderAnchorFocusTarget(
      document.getElementById('user-content-inside-summary'),
      reader,
    );
    expect(summaryResolved?.tagName).toBe('SUMMARY');
    expect(summaryResolved?.hasAttribute('tabindex')).toBe(false);

    const parentBlockResolved = resolveReaderAnchorFocusTarget(
      document.getElementById('user-content-parent-block'),
      reader,
    );
    expect(parentBlockResolved?.tagName).toBe('P');
    expect(parentBlockResolved?.getAttribute('tabindex')).toBe('-1');

    const { document: imageAnchorDoc } = parseHTML(
      '<div id="reader"><figure><a id="user-content-fig-1"><img src="https://cdn.example/fig.png" alt="Figure 1"></a></figure></div>',
    );
    const imageAnchor = imageAnchorDoc.getElementById('user-content-fig-1')!;
    // Chromium reports HTMLAnchorElement.tabIndex === 0 even without href,
    // while still refusing focus() unless tabindex="-1" is explicitly set.
    Object.defineProperty(imageAnchor, 'tabIndex', {
      configurable: true,
      get: () => 0,
    });
    const imageAnchorResolved = resolveReaderAnchorFocusTarget(
      imageAnchor,
      imageAnchorDoc.getElementById('reader'),
    );
    expect(imageAnchorResolved).toBe(imageAnchor);
    expect(imageAnchorResolved?.getAttribute('tabindex')).toBe('-1');
  });

  it('drops interactive form, button, select, label, and textarea chrome while preserving open dialog callouts and escaped code literals', () => {
    const sanitized = sanitizeHtml(
      '<article>' +
        '<p>Lead story paragraph.</p>' +
        '<button type="button">Share article</button>' +
        '<form><label>Subscribe</label><select><option>Weekly</option><option>Daily</option></select><textarea>Comment draft</textarea><input value="reader@example.com"></form>' +
        '<dialog open><p>Open callout note.</p><button>Dismiss</button></dialog>' +
        '<pre><code>&lt;button type="submit"&gt;Save&lt;/button&gt; &amp;&amp; &lt;form&gt;</code></pre>' +
        '</article>',
    );

    expect(sanitized).toContain('<p>Lead story paragraph.</p>');
    expect(sanitized).toContain('<p>Open callout note.</p>');
    expect(sanitized).not.toContain('Share article');
    expect(sanitized).not.toContain('Subscribe');
    expect(sanitized).not.toContain('Weekly');
    expect(sanitized).not.toContain('Comment draft');
    expect(sanitized).not.toContain('Dismiss');
    expect(sanitized).toContain(
      '<pre tabindex="0"><code>&lt;button type="submit"&gt;Save&lt;/button&gt; &amp;&amp; &lt;form&gt;</code></pre>',
    );

    const renderedWithCopyButton = renderContent(
      '<div class="code-wrapper"><button class="copy-btn">Copy snippet</button><pre><code>const answer = 42;\n// &lt;button&gt;escaped code sample&lt;/button&gt;</code></pre></div>',
    );
    expect(renderedWithCopyButton).toContain(
      '<pre tabindex="0"><code>const answer = 42;\n// &lt;button&gt;escaped code sample&lt;/button&gt;</code></pre>',
    );
    expect(renderedWithCopyButton).not.toContain('Copy snippet');
  });
});

describe('shared HTML scanner and entity helpers', () => {
  it('decodes typographic named entities and preserves plain strings', () => {
    expect(decodeHtmlEntities('Plain ASCII text')).toBe('Plain ASCII text');
    expect(
      decodeHtmlEntities(
        '&ldquo;Smart&rdquo; &mdash; &lsquo;quotes&rsquo; &ndash; wait&hellip;',
      ),
    ).toBe('“Smart” — ‘quotes’ – wait…');
  });

  it('exports srcset, ASCII lowercasing, delimiter, comment, and DOCTYPE helpers', () => {
    expect(toAsciiLowerCase('İSTANBUL <IMG SRC="X">')).toHaveLength(
      'İSTANBUL <IMG SRC="X">'.length,
    );
    expect(isHtmlWhitespace(' ')).toBe(true);
    expect(isHtmlWhitespace('A')).toBe(false);
    expect(isHtmlOpenTagDelimiter('/')).toBe(true);
    expect(isHtmlOpenTagDelimiter('>')).toBe(true);
    expect(isHtmlOpenTagDelimiter('x')).toBe(false);
    expect(isUsableImageSrc('https://example.com/a.jpg')).toBe(true);
    expect(isUsableImageSrc('data:image/gif;base64,R0lGODlhAQABAAAAACw=')).toBe(
      false,
    );
    expect(isUsableImageSrc('\u0001#frag')).toBe(false);

    expect(
      parseSrcsetCandidates(
        'https://example.com/1x.jpg 1x, https://example.com/2x.jpg?a=1,2 2x, javascript:alert(1) 3x',
      ),
    ).toEqual([
      { url: 'https://example.com/1x.jpg', descriptor: '1x', density: 1 },
      {
        url: 'https://example.com/2x.jpg?a=1,2',
        descriptor: '2x',
        density: 2,
      },
    ]);
    expect(
      serializeSrcsetCandidates(
        ' /1x.jpg 1x, https://example.com/2x.jpg 2x, javascript:alert(1) 3x ',
        (u) => (u ? new URL(u, 'https://example.com/posts/1').href : undefined),
      ),
    ).toBe('https://example.com/1x.jpg 1x, https://example.com/2x.jpg 2x');

    expect(
      stripHtmlComments(
        stripDoctypeDeclarations(
          '<!-- <p>hidden</p> --><!DOCTYPE html [ <!ENTITY x "a > b"> <!ENTITY cmt "<!--"> ]><p>visible</p>',
        ),
      ),
    ).toBe('<p>visible</p>');
    expect(
      stripDoctypeDeclarations(
        '<!DOCTYPE html [ <!ENTITY x "a > b"> <p>inside unclosed subset</p>',
      ),
    ).toBe('');
    expect(
      stripDoctypeDeclarations('<!-- <!DOCTYPE html [ --><p>preserved</p>'),
    ).toBe('<!-- <!DOCTYPE html [ --><p>preserved</p>');
    expect(findDoctypeEnd('<!DOCTYPE html [ <!ENTITY x "a > b"> ', 0)).toBe(-1);
    expect(isDoctypeDeclarationAt('<!doctype html>', 0)).toBe(true);
    expect(isDoctypeDeclarationAt('<!bogus>', 0)).toBe(false);
    expect(
      skipHtmlProlog('<!-- comment --><!DOCTYPE html [ <!ENTITY x "a > b"> '),
    ).toBe(-1);
    expect(
      parseOpeningTagAttributes(
        ' =src="https://bad.example/eq.jpg" "stray" = constructor="safe" src="https://good.example/ok.jpg" ',
      ),
    ).toEqual({
      '=src': 'https://bad.example/eq.jpg',
      '=': '',
      constructor: 'safe',
      src: 'https://good.example/ok.jpg',
    });
  });

  it('scans opening tags with quoted >, malformed < recovery, unclosed quotes, and acceptValue filtering', () => {
    expect(scanOpeningTagEnd('<img alt="a > b" src="ok.jpg">', 4)).toEqual({
      tagEnd: 29,
      nextIndex: 30,
    });
    expect(
      scanOpeningTagEnd('<img src="unclosed.jpg" <img src="ok.jpg">', 4),
    ).toEqual({
      tagEnd: -1,
      nextIndex: 24,
    });
    expect(scanOpeningTagEnd('<img src="unclosed', 4)).toEqual({
      tagEnd: -1,
      nextIndex: 18,
    });
    expect(
      scanOpeningTagEnd(
        '<meta content="unclosed><meta content="recovered">',
        5,
        {
          recoverUnclosedQuotes: true,
        },
      ),
    ).toEqual({
      tagEnd: 23,
      nextIndex: 24,
    });
    expect(findTagEnd('<div data-cmp="2 > 1">ok</div>', 4)).toBe(21);

    const seen: string[] = [];
    scanNamedOpeningTags(
      '<imgx src="bad"><p>İstanbul</p><img src="drop" <IMG/alt="2 > 1" src="" src="good.jpg" src="later.jpg">',
      'img',
      (rawAttrs) => {
        const parsed = parseOpeningTagAttributes(rawAttrs, {
          acceptValue: (_name, value) => isUsableImageSrc(value),
        });
        if (parsed.src) seen.push(parsed.src);
      },
    );
    expect(seen).toEqual(['good.jpg']);
  });

  it('preserves quoted >, first-wins duplicate attributes, and strips incomplete DOCTYPE subsets through sanitizeHtml and renderContent', () => {
    const html = renderContent(
      '<!DOCTYPE html [ <!ENTITY x "a > b"> <!ENTITY cmt "<!--"> ]>' +
        '<p title="a > b\nc < d="><a title="2 > 1" data-x=1"2 3" href="https://example.com/first" href="https://example.com/second">Link</a>' +
        '<img alt="3 > 2\n4 < 5=" data-x=1\'2 3\' src="https://example.com/one.jpg" src="https://example.com/two.jpg"></p>',
    );
    expect(html).toContain('href="https://example.com/first"');
    expect(html).not.toContain('https://example.com/second');
    expect(html).toContain('src="https://example.com/one.jpg"');
    expect(html).not.toContain('https://example.com/two.jpg');
    expect(html).toContain('>Link</a>');

    expect(
      sanitizeHtml(
        '<!DOCTYPE html [ <!ENTITY broken "a > b"> <p>Should be stripped</p><script>alert(1)</script>',
      ),
    ).toBe('');
  });

  it('decodes named HTML entities and XML byte encodings (UTF-8 BOM, UTF-16LE/BE, ISO-8859-1, windows-1252) without U+FFFD replacement characters', () => {
    expect(
      decodeHtmlEntities(
        'Tech &mdash; News &nbsp; &copy; 2026 &reg; &trade; &euro; Café &eacute; &Eacute; &uuml; &Uuml; &ntilde; &OElig; &#xD800;',
      ),
    ).toBe('Tech — News   © 2026 ® ™ € Café é É ü Ü ñ Œ &#xD800;');

    // ISO-8859-1 XML prolog bytes for "Café Münchner — Übung"
    const latin1Header =
      '<?xml version="1.0" encoding="ISO-8859-1"?><opml><body><outline text="Caf';
    const latin1Tail = ' M\xfcnchner \xa9"/></body></opml>';
    const latin1Str = `${latin1Header}\xe9${latin1Tail}`;
    const latin1Bytes = Uint8Array.from(latin1Str, (ch) => ch.charCodeAt(0));
    const decodedLatin1 = decodeXmlBytes(latin1Bytes);
    expect(decodedLatin1).toContain('Café Münchner ©');
    expect(decodedLatin1).not.toContain('\uFFFD');

    // windows-1252 smart punctuation (0x93 “, 0x94 ”, 0x97 —)
    const cp1252Prefix =
      '<?xml version="1.0" encoding="windows-1252"?><opml><body><outline text="';
    const cp1252Suffix = '"/></body></opml>';
    const cp1252Bytes = new Uint8Array([
      ...Array.from(cp1252Prefix, (c) => c.charCodeAt(0)),
      0x93,
      0x43,
      0x61,
      0x66,
      0xe9,
      0x20,
      0x97,
      0x20,
      0xc9,
      0x64,
      0x94,
      ...Array.from(cp1252Suffix, (c) => c.charCodeAt(0)),
    ]);
    const decodedCp1252 = decodeXmlBytes(cp1252Bytes);
    expect(decodedCp1252).toContain('“Café — Éd”');
    expect(decodedCp1252).not.toContain('\uFFFD');

    // UTF-16LE with BOM
    const utf16Text =
      '<?xml version="1.0" encoding="UTF-16"?><opml><body><outline text="Ångström Café"/></body></opml>';
    const utf16LeBytes = new Uint8Array(2 + utf16Text.length * 2);
    utf16LeBytes[0] = 0xff;
    utf16LeBytes[1] = 0xfe;
    for (let i = 0; i < utf16Text.length; i += 1) {
      const code = utf16Text.charCodeAt(i);
      utf16LeBytes[2 + i * 2] = code & 0xff;
      utf16LeBytes[2 + i * 2 + 1] = code >> 8;
    }
    const decodedUtf16Le = decodeXmlBytes(utf16LeBytes);
    expect(decodedUtf16Le).toContain('Ångström Café');
    expect(decodedUtf16Le).not.toContain('\uFFFD');

    // UTF-16BE with BOM
    const utf16BeBytes = new Uint8Array(2 + utf16Text.length * 2);
    utf16BeBytes[0] = 0xfe;
    utf16BeBytes[1] = 0xff;
    for (let i = 0; i < utf16Text.length; i += 1) {
      const code = utf16Text.charCodeAt(i);
      utf16BeBytes[2 + i * 2] = code >> 8;
      utf16BeBytes[2 + i * 2 + 1] = code & 0xff;
    }
    const decodedUtf16Be = decodeXmlBytes(utf16BeBytes);
    expect(decodedUtf16Be).toContain('Ångström Café');
    expect(decodedUtf16Be).not.toContain('\uFFFD');
  });

  it('decodes HTML bytes using BOM, HTTP Content-Type charset, and HTML meta charset declarations', () => {
    const encodeWindows1252Bytes = (
      parts: Array<string | number>,
    ): Uint8Array => {
      const bytes: number[] = [];
      for (const part of parts) {
        if (typeof part === 'number') {
          bytes.push(part);
        } else {
          for (let i = 0; i < part.length; i += 1) {
            bytes.push(part.charCodeAt(i));
          }
        }
      }
      return new Uint8Array(bytes);
    };

    // 1. <meta charset="windows-1252"> without HTTP header charset
    const metaCharsetBytes = encodeWindows1252Bytes([
      '<!doctype html><html><head><meta charset="windows-1252"><title>Caf',
      0xe9,
      ' ',
      0x97,
      ' ',
      0x93,
      'News',
      0x94,
      '</title></head><body><p>Price: 5',
      0x80,
      '</p></body></html>',
    ]);
    const decodedMeta = decodeHtmlBytes(metaCharsetBytes, 'text/html');
    expect(decodedMeta).toContain('Café — “News”');
    expect(decodedMeta).toContain('Price: 5€');
    expect(decodedMeta).not.toContain('\uFFFD');

    // 2. <meta http-equiv="Content-Type" content="..."> in both attribute orders
    const httpEquivFirstBytes = encodeWindows1252Bytes([
      '<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"></head><body><p>M',
      0xfc,
      'nchen ',
      0x97,
      ' Caf',
      0xe9,
      '</p></body></html>',
    ]);
    expect(decodeHtmlBytes(httpEquivFirstBytes)).toContain('München — Café');

    const contentFirstBytes = encodeWindows1252Bytes([
      "<html><head><meta content='text/html; charset=windows-1252' http-equiv='Content-Type' /></head><body><p>",
      0x93,
      'R',
      0xe9,
      'sum',
      0xe9,
      0x94,
      '</p></body></html>',
    ]);
    expect(decodeHtmlBytes(contentFirstBytes)).toContain('“Résumé”');

    // 3. Ignores <meta charset> inside HTML comments and honors the active tag
    const commentedMetaBytes = encodeWindows1252Bytes([
      '<!doctype html><html><head><!-- <meta charset="utf-8"> --><meta charset=windows-1252></head><body><p>Caf',
      0xe9,
      ' ',
      0x97,
      ' ',
      0x80,
      '</p></body></html>',
    ]);
    const decodedCommented = decodeHtmlBytes(commentedMetaBytes);
    expect(decodedCommented).toContain('Café — €');
    expect(decodedCommented).not.toContain('\uFFFD');

    // 4. Detects late <meta charset> within the first 4096 bytes and tolerates high bytes before <meta>
    const headPadding = `<!-- ${'x'.repeat(2500)} -->`;
    const lateMetaBytes = encodeWindows1252Bytes([
      '<!doctype html><html><head><title>50',
      0xa2,
      ' ',
      0xbc,
      '</title>',
      headPadding,
      '<meta charset="windows-1252"></head><body><p>Caf',
      0xe9,
      '</p></body></html>',
    ]);
    const decodedLate = decodeHtmlBytes(lateMetaBytes);
    expect(decodedLate).toContain('<title>50¢ ¼</title>');
    expect(decodedLate).toContain('<p>Café</p>');
    expect(decodedLate).not.toContain('\uFFFD');

    // 5. HTTP Content-Type charset takes precedence over conflicting <meta charset>
    const headerPrecedenceBytes = encodeWindows1252Bytes([
      '<!doctype html><html><head><meta charset="utf-8"></head><body><p>Caf',
      0xe9,
      ' ',
      0x97,
      ' ',
      0x80,
      '</p></body></html>',
    ]);
    const decodedHeader = decodeHtmlBytes(
      headerPrecedenceBytes,
      'text/html; charset=windows-1252',
    );
    expect(decodedHeader).toContain('Café — €');
    expect(decodedHeader).not.toContain('\uFFFD');

    // 6. BOM takes precedence over conflicting header and meta declarations
    const utf8BomBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(
        '<!doctype html><html><head><meta charset="windows-1252"></head><body><p>Café — €</p></body></html>',
      ),
    ]);
    expect(
      decodeHtmlBytes(utf8BomBytes, 'text/html; charset=windows-1252'),
    ).toContain('Café — €');

    const utf16Html =
      '<!doctype html><html><head><meta charset="windows-1252"></head><body><p>Ångström Café</p></body></html>';
    const utf16LeBytes = new Uint8Array(2 + utf16Html.length * 2);
    utf16LeBytes[0] = 0xff;
    utf16LeBytes[1] = 0xfe;
    for (let i = 0; i < utf16Html.length; i += 1) {
      const code = utf16Html.charCodeAt(i);
      utf16LeBytes[2 + i * 2] = code & 0xff;
      utf16LeBytes[2 + i * 2 + 1] = code >> 8;
    }
    expect(decodeHtmlBytes(utf16LeBytes, 'text/html')).toContain(
      'Ångström Café',
    );

    const utf16BeBytes = new Uint8Array(2 + utf16Html.length * 2);
    utf16BeBytes[0] = 0xfe;
    utf16BeBytes[1] = 0xff;
    for (let i = 0; i < utf16Html.length; i += 1) {
      const code = utf16Html.charCodeAt(i);
      utf16BeBytes[2 + i * 2] = code >> 8;
      utf16BeBytes[2 + i * 2 + 1] = code & 0xff;
    }
    expect(decodeHtmlBytes(utf16BeBytes, 'text/html')).toContain(
      'Ångström Café',
    );

    // 7. Unknown charset labels fall back cleanly to UTF-8
    const unknownCharsetBytes = new TextEncoder().encode(
      '<!doctype html><html><head><meta charset="x-nonexistent-charset"></head><body><p>Café UTF-8</p></body></html>',
    );
    expect(decodeHtmlBytes(unknownCharsetBytes, 'text/html')).toContain(
      'Café UTF-8',
    );
    expect(
      decodeHtmlBytes(
        unknownCharsetBytes,
        'text/html; charset=x-nonexistent-header',
      ),
    ).toContain('Café UTF-8');
  });

  it('treats a UTF-16 label from a <meta> tag as UTF-8', () => {
    for (const label of [
      'utf-16',
      'UTF-16LE',
      'utf-16be',
      'unicode',
      'ucs-2',
    ]) {
      for (const meta of [
        `<meta charset="${label}">`,
        `<meta http-equiv="Content-Type" content="text/html; charset=${label}">`,
      ]) {
        const bytes = new TextEncoder().encode(`<html>${meta}<p>Café — €</p>`);
        expect(decodeHtmlBytes(bytes, 'text/html')).toContain('Café — €');
      }
    }
  });

  it('unwraps <noscript> media tags, replaces adjacent placeholder images, promotes lazy .avif attributes, and drops non-media <noscript> text', () => {
    const baseUrl = 'https://publisher.example.com/stories/deep-dive';

    // 1. Preceding placeholder <img> + <noscript> <picture> with .avif <source>, plus <figure><figcaption>
    const precedingPlaceholderHtml = [
      '<p>Intro paragraph.</p>',
      '<figure>',
      '<img class="lazyload blur-up" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Placeholder" />',
      '<noscript>',
      '<picture>',
      '<source srcset="/media/diagram-800.avif 800w, /media/diagram-1600.avif 1600w" sizes="100vw" type="image/avif" />',
      '<img src="/media/diagram-fallback.jpg" alt="Architecture diagram" loading="lazy" />',
      '</picture>',
      '</noscript>',
      '<figcaption>Figure 1: Memory layout across NUMA nodes.</figcaption>',
      '</figure>',
    ].join('');

    const sanitizedPreceding = sanitizeHtml(precedingPlaceholderHtml, baseUrl);
    expect(sanitizedPreceding).toBe(
      '<p>Intro paragraph.</p>' +
        '<figure>' +
        '<picture>' +
        '<source srcset="https://publisher.example.com/media/diagram-800.avif 800w, https://publisher.example.com/media/diagram-1600.avif 1600w" sizes="100vw" type="image/avif" />' +
        '<img src="https://publisher.example.com/media/diagram-fallback.jpg" alt="Architecture diagram" loading="lazy" referrerpolicy="no-referrer" />' +
        '</picture>' +
        '<figcaption>Figure 1: Memory layout across NUMA nodes.</figcaption>' +
        '</figure>',
    );
    expect(renderContent(sanitizedPreceding, baseUrl)).toBe(sanitizedPreceding);

    // 2. Following placeholder <img> after <noscript>, entity-escaped <noscript>, and full <figure> inside <noscript>
    const followingAndEscapedHtml = [
      '<noscript>&lt;img src="/media/lead-hero.avif" alt="Lead AVIF"&gt;</noscript>',
      ' <img src="/assets/1x1-spacer.gif" class="lazyload" alt="Spacer" />',
      '<noscript><figure><a href="/media/full-chart.avif"><img src="/media/chart.avif" alt="Throughput chart"></a><figcaption>Throughput in <em>ops/sec</em>.</figcaption></figure></noscript>',
      '<img data-orig-file="/media/gallery-photo.avif" data-lazy-srcset="/media/gallery-photo-640.avif 640w, /media/gallery-photo-1280.avif 1280w" data-sizes="(max-width: 768px) 100vw, 768px" alt="Gallery" />',
    ].join('');

    const sanitizedFollowing = sanitizeHtml(followingAndEscapedHtml, baseUrl);
    expect(sanitizedFollowing).toContain(
      '<img src="https://publisher.example.com/media/lead-hero.avif" alt="Lead AVIF" referrerpolicy="no-referrer" />',
    );
    expect(sanitizedFollowing).not.toContain('1x1-spacer.gif');
    expect(sanitizedFollowing).toContain(
      '<figure><a href="https://publisher.example.com/media/full-chart.avif" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Throughput chart" data-image-link="true"><img src="https://publisher.example.com/media/chart.avif" alt="Throughput chart" referrerpolicy="no-referrer" /></a><figcaption>Throughput in <em>ops/sec</em>.</figcaption></figure>',
    );
    expect(sanitizedFollowing).toContain(
      '<img alt="Gallery" src="https://publisher.example.com/media/gallery-photo.avif" srcset="https://publisher.example.com/media/gallery-photo-640.avif 640w, https://publisher.example.com/media/gallery-photo-1280.avif 1280w" sizes="(max-width: 768px) 100vw, 768px" referrerpolicy="no-referrer" />',
    );

    // 3. Non-media <noscript> text, links, scripts, and unsafe image URLs are dropped cleanly
    const nonMediaAndUnsafeNoscript = [
      '<p>Article body.</p>',
      '<noscript>Please enable JavaScript to view interactive comments and <a href="https://publisher.example.com/help">settings</a>.</noscript>',
      '<noscript><div class="fallback-banner"><p>JavaScript is disabled in your browser.</p><script>alert(1)</script><img src="/media/static-map.avif" alt="Static map"></div></noscript>',
      '<noscript><img src="javascript:alert(1)" onerror="alert(1)"><iframe src="https://evil.example/embed"></iframe></noscript>',
    ].join('');

    const sanitizedMixed = sanitizeHtml(nonMediaAndUnsafeNoscript, baseUrl);
    expect(sanitizedMixed).toBe(
      '<p>Article body.</p><img src="https://publisher.example.com/media/static-map.avif" alt="Static map" referrerpolicy="no-referrer" />',
    );
    expect(sanitizedMixed).not.toMatch(
      /enable JavaScript|disabled in your browser|alert|iframe|evil\.example/i,
    );

    // 4. Repeated/unclosed <noscript> payloads stay bounded in linear time
    const start = performance.now();
    const unclosedNoscript = sanitizeHtml(
      '<p>Kept intro</p>' + '<noscript>'.repeat(8000),
    );
    const elapsedMs = performance.now() - start;
    expect(unclosedNoscript).toBe('<p>Kept intro</p>');
    expect(elapsedMs).toBeLessThan(50);
  });

  it('strips outbound tracking parameters, drops 1x1/0x0 pixel images, and emits referrerpolicy="no-referrer" on external links and images', () => {
    const baseUrl = 'https://publisher.example.com/posts/privacy';
    const html = sanitizeHtml(
      [
        '<p><a href="https://example.org/story?utm_source=rss&utm_medium=feed&UTM_CAMPAIGN=spring&fbclid=fb1&gclid=g1&dclid=d1&msclkid=m1&mc_cid=c1&mc_eid=e1&id=123&ref=main&source=docs#top" referrerpolicy="unsafe-url">Tracked link</a></p>',
        '<p><a href="/posts/privacy?utm_source=rss#fn1" referrerpolicy="unsafe-url">Same-doc footnote</a></p>',
        '<p><a href="mailto:reader@example.org">Email</a></p>',
        '<img src="https://tracker.example.net/pixel-1.gif" width="1" height="1" alt="" />',
        '<img src="https://tracker.example.net/pixel-1px.gif" width="1px" height="1px" />',
        '<img src="https://tracker.example.net/pixel-0.gif" width="0" height="0" />',
        '<img src="https://tracker.example.net/pixel-0px.gif" width="0px" height="0px" />',
        '<img src="https://cdn.example.net/photo.jpg" width="800" height="600" alt="Photo" referrerpolicy="unsafe-url" />',
        '<img src="https://cdn.example.net/nodims.jpg" alt="No dims" />',
        '<img src="https://cdn.example.net/thin.jpg" width="1" height="200" alt="Divider" />',
        '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" data-src="https://cdn.example.net/lazy-real.jpg" alt="Lazy real" />',
      ].join(''),
      baseUrl,
    );

    // Tracking params stripped, functional params & hash preserved
    expect(html).toContain(
      '<a href="https://example.org/story?id=123&amp;ref=main&amp;source=docs#top" referrerpolicy="no-referrer" target="_blank" rel="noopener noreferrer">Tracked link</a>',
    );
    for (const param of [
      'utm_source',
      'utm_medium',
      'UTM_CAMPAIGN',
      'fbclid',
      'gclid',
      'dclid',
      'msclkid',
      'mc_cid',
      'mc_eid',
    ]) {
      expect(html).not.toContain(param);
    }

    // Same-document fragment link preserved without target/rel/referrerpolicy
    expect(html).toContain('<a href="#user-content-fn1">Same-doc footnote</a>');

    // mailto link preserved with referrerpolicy="no-referrer"
    expect(html).toContain(
      '<a href="mailto:reader@example.org" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Email</a>',
    );

    // 1x1 and 0x0 pixel images dropped (including 1px and 0px forms)
    expect(html).not.toContain('pixel-1.gif');
    expect(html).not.toContain('pixel-1px.gif');
    expect(html).not.toContain('pixel-0.gif');
    expect(html).not.toContain('pixel-0px.gif');

    // Normal images, images without explicit dimensions, non-pixel 1x200, and lazy-promoted images kept with referrerpolicy="no-referrer"
    expect(html).toContain(
      '<img src="https://cdn.example.net/photo.jpg" width="800" height="600" alt="Photo" referrerpolicy="no-referrer" />',
    );
    expect(html).toContain(
      '<img src="https://cdn.example.net/nodims.jpg" alt="No dims" referrerpolicy="no-referrer" />',
    );
    expect(html).toContain(
      '<img src="https://cdn.example.net/thin.jpg" width="1" height="200" alt="Divider" referrerpolicy="no-referrer" />',
    );
    expect(html).toContain(
      '<img src="https://cdn.example.net/lazy-real.jpg" alt="Lazy real" referrerpolicy="no-referrer" />',
    );
    expect(html).not.toContain('unsafe-url');
  });

  it('emits data-footnote-ref="true" only for semantic footnote fragment links and excludes backlinks and normal links', () => {
    const html = sanitizeHtml(
      [
        '<p>First<sup id="fnref-1"><a href="#fn-1" role="doc-noteref" class="ignored">1</a></sup></p>',
        '<p>Second<sup><a href="#fn-2" epub:type="noteref">2</a></sup></p>',
        '<p>Third<sup><a href="#fn-3" class="footnote-ref extra">3</a></sup></p>',
        '<p>Fourth<sup><a href="#fn-4" class="footnote">4</a></sup></p>',
        '<p>Fifth<sup><a href="#fn-5" data-footnote-ref>5</a></sup></p>',
        '<p>Sixth<sup><a href="#fn-6" rel="footnote">6</a></sup></p>',
        '<p>Normal <a href="#section-2">Section 2</a> and <a href="https://example.org/note" role="doc-noteref" data-footnote-ref="custom">External</a></p>',
        '<p>Injected <a href="#section-3" data-footnote-ref="evil">Not a footnote</a></p>',
        '<ol>',
        '<li id="fn-1">Note 1 <a href="#fnref-1" role="doc-backlink" class="footnote-backref">↩</a></li>',
        '<li id="fn-2">Note 2 <a href="#fnref-2" epub:type="backlink" class="footnote-ref">↩</a></li>',
        '<li id="fn-3">Note 3 <a href="#fnref-3" role="doc-noteref">↩</a></li>',
        '</ol>',
      ].join(''),
    );

    expect(html).toContain(
      '<a href="#user-content-fn-1" data-footnote-ref="true">1</a>',
    );
    expect(html).toContain(
      '<a href="#user-content-fn-2" data-footnote-ref="true">2</a>',
    );
    expect(html).toContain(
      '<a href="#user-content-fn-3" data-footnote-ref="true">3</a>',
    );
    expect(html).toContain(
      '<a href="#user-content-fn-4" data-footnote-ref="true">4</a>',
    );
    expect(html).toContain(
      '<a href="#user-content-fn-5" data-footnote-ref="true">5</a>',
    );
    expect(html).toContain(
      '<a href="#user-content-fn-6" data-footnote-ref="true">6</a>',
    );

    // Strips role, epub:type, class, and arbitrary data-footnote-ref values
    expect(html).not.toContain('role=');
    expect(html).not.toContain('epub:type=');
    expect(html).not.toContain('class=');
    expect(html).not.toContain('data-footnote-ref="custom"');
    expect(html).not.toContain('data-footnote-ref="evil"');

    // Normal fragment links, external links, and backlinks do not get data-footnote-ref
    expect(html).toContain('<a href="#user-content-section-2">Section 2</a>');
    expect(html).toContain(
      '<a href="https://example.org/note" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">External</a>',
    );
    expect(html).toContain(
      '<a href="#user-content-section-3">Not a footnote</a>',
    );
    expect(html).toContain('<a href="#user-content-fnref-1">↩</a>');
    expect(html).toContain('<a href="#user-content-fnref-2">↩</a>');
    expect(html).toContain('<a href="#user-content-fnref-3">↩</a>');

    // Idempotent when re-sanitized
    const resanitized = sanitizeHtml(html);
    expect(resanitized).toContain(
      '<a href="#user-content-fn-1" data-footnote-ref="true">1</a>',
    );
  });

  it('preserves safe language-* / lang-* classes and data-language on code and pre while dropping unsafe values and other classes', () => {
    const markdownHtml = formatContent(
      '```TypeScript\nconst answer: number = 42;\n```\n\n```c++\nint main() { return 0; }\n```',
    );
    expect(markdownHtml).toContain(
      '<pre tabindex="0"><code data-language="typescript">const answer: number = 42;\n</code></pre>',
    );
    expect(markdownHtml).toContain(
      '<pre tabindex="0"><code data-language="c++">int main() { return 0; }\n</code></pre>',
    );
    expect(markdownHtml).not.toContain('class=');

    const rawHtml = renderContent(
      [
        '<pre class="hljs lang-c# extra-class"><code>Console.WriteLine();</code></pre>',
        '<pre data-language="  Node.js  "><code class="language-ignored">console.log(1);</code></pre>',
        '<pre><code class="highlight language-x86_64">mov eax, 1</code></pre>',
        '<pre data-language="invalid lang!" class="language-rust"><code data-language="bad/lang">fn main() {}</code></pre>',
        `<pre><code class="language-${'a'.repeat(33)}">too long</code></pre>`,
        '<pre data-language="javascript:alert(1)"><code class="language-foo&quot;onclick=1">unsafe</code></pre>',
        '<p>Inline <code class="not-a-lang">foo()</code> stays plain.</p>',
      ].join(''),
    );

    expect(rawHtml).toContain(
      '<pre tabindex="0" data-language="c#"><code>Console.WriteLine();</code></pre>',
    );
    expect(rawHtml).toContain(
      '<pre data-language="node.js" tabindex="0"><code data-language="ignored">console.log(1);</code></pre>',
    );
    expect(rawHtml).toContain(
      '<pre tabindex="0"><code data-language="x86_64">mov eax, 1</code></pre>',
    );
    expect(rawHtml).toContain(
      '<pre data-language="rust" tabindex="0"><code>fn main() {}</code></pre>',
    );
    expect(rawHtml).toContain('<pre tabindex="0"><code>too long</code></pre>');
    expect(rawHtml).toContain('<pre tabindex="0"><code>unsafe</code></pre>');
    expect(rawHtml).toContain('<p>Inline <code>foo()</code> stays plain.</p>');
    expect(rawHtml).not.toContain('class=');
    expect(rawHtml).not.toContain('javascript:alert');
    expect(rawHtml).not.toContain('onclick');
  });

  it('defers img and source src/srcset attributes at render time only when hideImages is enabled', () => {
    const raw =
      '<figure>' +
      '<picture>' +
      '<source srcset="https://example.com/photo-2x.webp 2x" type="image/webp">' +
      '<img src="https://example.com/photo.jpg" srcset="https://example.com/photo-1x.jpg 1x" alt="src=literal alt" title="Studio shot">' +
      '</picture>' +
      '<figcaption>Caption text</figcaption>' +
      '</figure>';

    const defaultHtml = renderContent(raw, 'https://example.com/post');
    const explicitFalseHtml = renderContent(
      raw,
      'https://example.com/post',
      undefined,
      { hideImages: false },
    );
    expect(explicitFalseHtml).toBe(defaultHtml);
    expect(defaultHtml).not.toContain('data-deferred-src');
    expect(defaultHtml).not.toContain('data-deferred-srcset');
    expect(defaultHtml).toContain('src="https://example.com/photo.jpg"');
    expect(defaultHtml).toContain(
      'srcset="https://example.com/photo-2x.webp 2x"',
    );

    const deferredHtml = renderContent(
      raw,
      'https://example.com/post',
      undefined,
      { hideImages: true },
    );
    expect(deferredHtml).toContain(
      'data-deferred-src="https://example.com/photo.jpg"',
    );
    expect(deferredHtml).toContain(
      'data-deferred-srcset="https://example.com/photo-1x.jpg 1x"',
    );
    expect(deferredHtml).toContain(
      'data-deferred-srcset="https://example.com/photo-2x.webp 2x"',
    );
    expect(deferredHtml).toContain('alt="src=literal alt"');
    expect(deferredHtml).not.toMatch(/<(?:img|source)\b[^>]*\ssrc=/i);
    expect(deferredHtml).not.toMatch(/<(?:img|source)\b[^>]*\ssrcset=/i);
  });

  it('formats live reading progress pill for time-left, percent, and null reading time fallback', () => {
    expect(formatReadingProgressPill(0, 7, 'time-left')).toEqual({
      text: '7 min left',
      percent: 0,
      isFallbackPercent: false,
    });
    expect(formatReadingProgressPill(50, 7, 'time-left')).toEqual({
      text: '4 min left',
      percent: 50,
      isFallbackPercent: false,
    });
    expect(formatReadingProgressPill(90, 7, 'time-left')).toEqual({
      text: '< 1 min left',
      percent: 90,
      isFallbackPercent: false,
    });
    expect(formatReadingProgressPill(1, 1, 'time-left')).toEqual({
      text: '< 1 min left',
      percent: 1,
      isFallbackPercent: false,
    });
    expect(formatReadingProgressPill(100, 7, 'time-left')).toEqual({
      text: 'Done',
      percent: 100,
      isFallbackPercent: false,
    });

    expect(formatReadingProgressPill(42, 7, 'percent')).toEqual({
      text: '42%',
      percent: 42,
      isFallbackPercent: false,
    });
    expect(formatReadingProgressPill(100, 7, 'percent')).toEqual({
      text: '100%',
      percent: 100,
      isFallbackPercent: false,
    });

    expect(formatReadingProgressPill(0, null, 'time-left')).toEqual({
      text: '0%',
      percent: 0,
      isFallbackPercent: true,
    });
    expect(formatReadingProgressPill(42, null, 'time-left')).toEqual({
      text: '42%',
      percent: 42,
      isFallbackPercent: true,
    });
    expect(formatReadingProgressPill(Number.NaN, null, 'time-left')).toEqual({
      text: '0%',
      percent: 0,
      isFallbackPercent: true,
    });
    expect(formatReadingProgressPill(-10, 5, 'time-left')).toEqual({
      text: '5 min left',
      percent: 0,
      isFallbackPercent: false,
    });
    expect(formatReadingProgressPill(120, 5, 'time-left')).toEqual({
      text: 'Done',
      percent: 100,
      isFallbackPercent: false,
    });
  });
});
