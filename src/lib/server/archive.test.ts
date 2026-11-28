import dns from 'node:dns/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractWithCssSelector,
  fetchArchivedArticle,
  fetchPublisherArticle,
  isCloudflareChallenge,
  isGarbageContent,
  isJinaErrorPayload,
  validateCssSelector,
} from './archive';

const linkedomTracker = vi.hoisted(() => ({ parseHtmlCalls: 0 }));

vi.mock('linkedom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('linkedom')>();
  return {
    ...actual,
    parseHTML: (...args: Parameters<typeof actual.parseHTML>) => {
      linkedomTracker.parseHtmlCalls += 1;
      return actual.parseHTML(...args);
    },
  };
});

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

describe('archive fetching safety and challenge detection', () => {
  beforeEach(() => {
    linkedomTracker.parseHtmlCalls = 0;
    vi.spyOn(dns, 'lookup').mockImplementation(async (hostname: string) => {
      if (hostname.includes('private') || hostname.includes('127.0.0.1')) {
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      return [{ address: '93.184.216.34', family: 4 }] as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not send private article URLs to archive services', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchArchivedArticle(
      'http://169.254.169.254/latest/meta-data',
      'metadata',
    );

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects Cloudflare challenge pages in fetchPublisherArticle', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        '<html><head><title>Just a moment...</title></head><body><article><p>Verify you are a human by completing the action below. Ray ID: 123456</p></article></body></html>',
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchPublisherArticle('https://93.184.216.34/story');
    expect(result).toBeNull();
  });

  it('preserves https:// when building r.jina.ai URLs and rejects Jina Warning error payloads', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith('https://r.jina.ai/')) {
        return new Response(
          'Title: Access Denied\nURL Source: https://93.184.216.34/story\nWarning: Target URL returned error 403: Forbidden\nMarkdown Content:\nAccess denied',
          {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          },
        );
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchArchivedArticle(
      'https://93.184.216.34/story',
      'Story Title',
    );

    expect(result).toBeNull();
    expect(requestedUrls).toContain(
      'https://r.jina.ai/https://93.184.216.34/story',
    );
    expect(requestedUrls).not.toContain(
      'https://r.jina.ai/http://93.184.216.34/story',
    );
  });

  it('detects challenge and error wrappers accurately', () => {
    expect(
      isCloudflareChallenge(
        '<html><body>Just a moment... Enable JavaScript and cookies to continue</body></html>',
      ),
    ).toBe(true);
    expect(
      isJinaErrorPayload(
        'Title: Story\nWarning: Target URL returned error 403: Forbidden\nMarkdown Content:\nBlocked',
      ),
    ).toBe(true);
    expect(
      isGarbageContent(
        '<p>Target URL returned error 404: Page not found on this server</p>',
      ),
    ).toBe(true);
  });

  it('validates CSS selector syntax accurately', () => {
    expect(validateCssSelector('  ')).toEqual({ valid: true, normalized: '' });
    expect(
      validateCssSelector(
        '  article  .post-body ,  [itemprop="articleBody"] > p:not(.ad) ',
      ),
    ).toEqual({
      valid: true,
      normalized: 'article .post-body , [itemprop="articleBody"] > p:not(.ad)',
    });
    expect(validateCssSelector('article:has(> .lead)')).toEqual({
      valid: true,
      normalized: 'article:has(> .lead)',
    });

    for (const invalid of [
      'div[',
      'div >',
      '> p',
      'div,,p',
      ',div',
      'div,',
      '.123',
      '#123',
      'a[href=]',
      'div:not()',
      'div:nth-child(abc)',
      'div$foo',
      'body { color: red }',
    ]) {
      expect(validateCssSelector(invalid).valid).toBe(false);
    }
  });

  it('evaluates CSS selector rules before Readability and falls back to Readability when selector misses', async () => {
    const nonStandardHtml = `<!doctype html>
      <html>
        <head><title>Custom Layout Post</title></head>
        <body>
          <article>
            <h1>Custom Layout Post</h1>
            <p>Readability default paragraph one containing substantial article prose so Readability recognizes the main article container when custom selectors miss.</p>
            <p>Readability default paragraph two continuing the main narrative with enough sentences, punctuation, and structure to outscore auxiliary custom containers.</p>
            <p>Readability default paragraph three concluding the primary article section with additional editorial detail for fallback verification.</p>
          </article>
          <aside class="custom-story-shell" data-story="1">
            <div class="custom-story-body">
              <p>Custom CSS selector extracted paragraph one with detailed technical explanation.</p>
              <p><a href="/docs/guide">Relative guide link</a> and second paragraph from custom container.</p>
            </div>
          </aside>
        </body>
      </html>`;

    // Deduplicates overlapping nested matches when both outer and inner match
    const direct = extractWithCssSelector(
      nonStandardHtml,
      'https://93.184.216.34/posts/1',
      '.custom-story-shell, .custom-story-body',
    );
    expect(direct?.content).toContain(
      'Custom CSS selector extracted paragraph one',
    );
    expect(direct?.content).toContain('https://93.184.216.34/docs/guide');
    expect(
      direct?.content.match(/Custom CSS selector extracted paragraph one/g),
    ).toHaveLength(1);

    const fetchMock = vi.fn(
      async () =>
        new Response(nonStandardHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const withMatchingSelector = await fetchPublisherArticle(
      'https://93.184.216.34/posts/1',
      undefined,
      '.custom-story-body',
    );
    expect(withMatchingSelector?.content).toContain(
      'Custom CSS selector extracted paragraph one',
    );
    expect(withMatchingSelector?.content).not.toContain(
      'Readability default paragraph',
    );

    // Falls back to Readability without refetching when CSS selector misses
    const withMissingSelector = await fetchPublisherArticle(
      'https://93.184.216.34/posts/1',
      undefined,
      '.non-existent-container',
    );
    expect(withMissingSelector?.content).toContain(
      'Readability default paragraph',
    );

    // Blocks SSRF private publisher URLs even when CSS selector is configured
    fetchMock.mockClear();
    const ssrfBlocked = await fetchPublisherArticle(
      'http://127.0.0.1:8080/internal',
      undefined,
      '.custom-story-body',
    );
    expect(ssrfBlocked).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reuses cached probe document in validateCssSelector without reparsing HTML', () => {
    linkedomTracker.parseHtmlCalls = 0;

    expect(
      validateCssSelector('main > article.story, section:has(> h2)'),
    ).toEqual({
      valid: true,
      normalized: 'main > article.story, section:has(> h2)',
    });
    expect(validateCssSelector('div:nth-child(abc)')).toEqual({
      valid: false,
      error: 'Invalid CSS selector syntax',
    });
    expect(validateCssSelector('a'.repeat(501)).valid).toBe(false);
    expect(validateCssSelector('article\u0000p').valid).toBe(false);

    expect(linkedomTracker.parseHtmlCalls).toBe(0);
  });

  it('deduplicates nested CSS matches in one parse, strips title tags, resolves relative URLs, and preserves code literals', () => {
    const html = `<!doctype html>
      <html>
        <head><title>Release <b>Notes</b> &amp; Guide</title></head>
        <body>
          <div class="story-shell">
            <section class="story-section">
              <div class="story-leaf">
                <p>Nested paragraph content kept once with <a href="../docs/api">API docs</a> and <img src="/media/chart.png" alt="Chart">.</p>
                <pre><code>const snippet = '&lt;a href="/literal/path"&gt;Keep relative literal&lt;/a&gt;';</code></pre>
              </div>
            </section>
          </div>
          <aside class="story-callout">
            <p>Sibling callout block preserved in document order.</p>
          </aside>
        </body>
      </html>`;

    linkedomTracker.parseHtmlCalls = 0;
    expect(
      extractWithCssSelector(
        html,
        'https://93.184.216.34/blog/v2/post',
        'div[',
      ),
    ).toBeNull();
    expect(linkedomTracker.parseHtmlCalls).toBe(0);

    linkedomTracker.parseHtmlCalls = 0;
    expect(
      extractWithCssSelector(
        html,
        'https://93.184.216.34/blog/v2/post',
        'div:nth-child(abc)',
      ),
    ).toBeNull();
    expect(linkedomTracker.parseHtmlCalls).toBe(1);

    linkedomTracker.parseHtmlCalls = 0;
    const extracted = extractWithCssSelector(
      html,
      'https://93.184.216.34/blog/v2/post',
      '.story-shell, .story-section, .story-leaf, .story-callout',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(extracted?.title).toBe('Release  Notes  & Guide');
    expect(
      extracted?.content.match(/Nested paragraph content kept once/g),
    ).toHaveLength(1);
    expect(extracted?.content).toContain(
      'href="https://93.184.216.34/blog/docs/api"',
    );
    expect(extracted?.content).toContain(
      'src="https://93.184.216.34/media/chart.png"',
    );
    expect(extracted?.content).toContain(
      '&lt;a href="/literal/path"&gt;Keep relative literal&lt;/a&gt;',
    );
    expect(extracted?.content.indexOf('Nested paragraph content')).toBeLessThan(
      extracted?.content.indexOf('Sibling callout block') ?? -1,
    );
  });

  it('parses publisher HTML once across CSS extraction, Readability fallback, and og:image lookup', async () => {
    const publisherHtml = `<!doctype html>
      <html>
        <head>
          <meta property="og:title" content="OG Headline &amp; Analysis">
          <meta name="OG:IMAGE" content="/assets/og-banner.webp">
          <title>Fallback Window Title</title>
        </head>
        <body>
          <article>
            <h1>Fallback Window Title</h1>
            <p>Primary Readability paragraph one with comprehensive narrative prose so Readability scores this article body reliably during fallback extraction.</p>
            <p>Primary Readability paragraph two with <a href="related/deep-dive">relative article link</a> and enough sentences to exceed content thresholds.</p>
            <p>Primary Readability paragraph three wrapping up the main story body with additional context and analysis.</p>
          </article>
          <section class="custom-body">
            <p>Custom selector body with <a href="/guides/setup">relative setup link</a> and detailed explanation.</p>
          </section>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(publisherHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );

    // 1. CSS selector hit: parses HTML once and resolves og:title + relative og:image
    linkedomTracker.parseHtmlCalls = 0;
    const selectorHit = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/perf',
      undefined,
      '.custom-body',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(selectorHit?.title).toBe('OG Headline & Analysis');
    expect(selectorHit?.imageUrl).toBe(
      'https://93.184.216.34/assets/og-banner.webp',
    );
    expect(selectorHit?.content).toContain(
      'href="https://93.184.216.34/guides/setup"',
    );

    // 2. CSS selector miss -> Readability fallback: still parses HTML only once and retains og:image
    linkedomTracker.parseHtmlCalls = 0;
    const fallbackHit = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/perf',
      undefined,
      '.missing-selector',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(fallbackHit?.title).toBe('OG Headline & Analysis');
    expect(fallbackHit?.imageUrl).toBe(
      'https://93.184.216.34/assets/og-banner.webp',
    );
    expect(fallbackHit?.content).toContain('Primary Readability paragraph one');
    expect(fallbackHit?.content).toContain(
      'href="https://93.184.216.34/articles/2026/related/deep-dive"',
    );

    // 3. Rejects non-http(s) og:image URLs while preserving single-parse Readability extraction
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            publisherHtml.replace(
              '/assets/og-banner.webp',
              'javascript:alert(1)',
            ),
            {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            },
          ),
      ),
    );
    linkedomTracker.parseHtmlCalls = 0;
    const unsafeImageResult = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/perf',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(unsafeImageResult?.imageUrl).toBeUndefined();
    expect(unsafeImageResult?.content).toContain(
      'Primary Readability paragraph one',
    );
  });
});
