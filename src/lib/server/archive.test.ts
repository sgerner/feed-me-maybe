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

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

describe('archive fetching safety and challenge detection', () => {
  beforeEach(() => {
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

  it('selects the longest closed <article> or <main> fallback block and strips HTML comments', async () => {
    const snapshotHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head>
          <!-- <title>Commented Out Title</title> -->
          <title>Fallback &amp; Snapshot Title</title>
        </head>
        <body>
          <div aria-hidden="true">
            <!-- <article><p>${'Commented article padding '.repeat(30)}</p></article> -->
            <articles><p>Non-matching tag prefix should be ignored.</p></articles>
            <article class="short-card"><p>Short note.</p></article>
            <main id="primary">
              <p>Brief main block that is longer than short-card and closes cleanly.</p>
            </main>
          </div>
        </body>
      </html>`;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://archive.is/')) {
        return new Response(snapshotHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const archived = await fetchArchivedArticle(
      'https://93.184.216.34/short-post',
      'Default Fallback Title',
    );

    expect(archived).not.toBeNull();
    expect(archived?.content).not.toContain('readability-page-1');
    expect(archived?.title).toBe('Fallback & Snapshot Title');
    expect(archived?.content).toContain(
      'Brief main block that is longer than short-card and closes cleanly.',
    );
    expect(archived?.content).not.toContain('Short note.');
    expect(archived?.content).not.toContain('Non-matching tag prefix');
    expect(archived?.content).not.toContain('Commented article padding');

    const longerArticleHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head><title>İstanbul Article Wins</title></head>
        <body>
          <div aria-hidden="true">
            <p>İstanbul</p>
            <main><p>Tiny main.</p></main>
            <ARTICLE class="featured">
              <p>Longer closed uppercase article block wins over shorter main block.</p>
            </ARTICLE>
          </div>
        </body>
      </html>`;

    fetchMock.mockImplementationOnce(
      async () =>
        new Response(longerArticleHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );

    const articleResult = await fetchArchivedArticle(
      'https://93.184.216.34/featured-post',
      'Default Fallback Title',
    );
    expect(articleResult?.content).not.toContain('readability-page-1');
    expect(articleResult?.title).toBe('İstanbul Article Wins');
    expect(articleResult?.content).toContain(
      'Longer closed uppercase article block wins over shorter main block.',
    );
    expect(articleResult?.content).not.toContain('Tiny main.');

    const unclosedBodyHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <body>
          <div aria-hidden="true">
            <article><p>Full HTML fallback when neither article nor body closes.</p>
          </div>`;

    fetchMock.mockImplementationOnce(
      async () =>
        new Response(unclosedBodyHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );

    const fullHtmlFallback = await fetchArchivedArticle(
      'https://93.184.216.34/unclosed-body',
      'Fallback Title Used',
    );
    expect(fullHtmlFallback?.content).not.toContain('readability-page-1');
    expect(fullHtmlFallback?.title).toBe('Fallback Title Used');
    expect(fullHtmlFallback?.content).toContain(
      'Full HTML fallback when neither article nor body closes.',
    );
  });

  it('scans 16,000 unclosed fallback tags in linear time without backtracking or stack overflow', async () => {
    const buildHtml = (title: string, tagCount: number) =>
      `<!doctype html><html><head><title>${title}</title></head><body><!-- ${'<article>'.repeat(tagCount)} --></body></html>`;

    const buildUnclosedMarkupHtml = (tagCount: number) =>
      `<!doctype html><html style="background-color:#EEEEEE"><head>${'<title>'.repeat(tagCount)}</head><body><div aria-hidden="true">${'<article>'.repeat(tagCount)}${'<main>'.repeat(tagCount)}<p>Recovered body text after unclosed tags.</p></div></body></html>`;

    let currentHtml = buildHtml('Warmup', 100);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (
        url === 'https://93.184.216.34/warmup' ||
        url === 'https://93.184.216.34/base' ||
        url === 'https://93.184.216.34/small' ||
        url === 'https://93.184.216.34/large'
      ) {
        return new Response(currentHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.startsWith('https://archive.is/https://93.184.216.34/unclosed')) {
        return new Response(currentHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Warm up JIT before timing
    await fetchArchivedArticle('https://93.184.216.34/warmup', 'Warmup');

    currentHtml = buildHtml('Baseline', 0);
    const baseStart = performance.now();
    const baselineResult = await fetchArchivedArticle(
      'https://93.184.216.34/base',
      'Baseline',
    );
    const baselineMs = performance.now() - baseStart;
    expect(baselineResult).toBeNull();

    currentHtml = buildHtml('Small', 4_000);
    const smallStart = performance.now();
    const smallResult = await fetchArchivedArticle(
      'https://93.184.216.34/small',
      'Small',
    );
    const smallMs = performance.now() - smallStart;
    expect(smallResult).toBeNull();

    currentHtml = buildHtml('Large', 16_000);
    const largeStart = performance.now();
    const largeResult = await fetchArchivedArticle(
      'https://93.184.216.34/large',
      'Large',
    );
    const largeMs = performance.now() - largeStart;
    expect(largeResult).toBeNull();

    const netSmall = Math.max(1, smallMs - baselineMs);
    const netLarge = Math.max(1, largeMs - baselineMs);
    const ratio = netLarge / netSmall;

    expect(largeMs).toBeLessThan(600);
    expect(ratio).toBeLessThan(8.0);

    // Also verify uncommented 16,000 unclosed <title>, <article>, and <main> tags fall back to <body> cleanly
    currentHtml = buildUnclosedMarkupHtml(16_000);
    const unclosedStart = performance.now();
    const recovered = await fetchArchivedArticle(
      'https://93.184.216.34/unclosed',
      'Fallback When Title Unclosed',
    );
    const unclosedMs = performance.now() - unclosedStart;

    expect(unclosedMs).toBeLessThan(600);
    expect(recovered).not.toBeNull();
    expect(recovered?.content).not.toContain('readability-page-1');
    expect(recovered?.title).toBe('Fallback When Title Unclosed');
    expect(recovered?.content).toContain(
      'Recovered body text after unclosed tags.',
    );
  });
});
