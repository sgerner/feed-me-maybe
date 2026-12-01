import http from 'node:http';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
} from '#lib/server/db/test-db.ts';
import {
  extractArticleImages,
  extractFirstContentImageSrc,
} from './article-images';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://127.0.0.1/articles/test-article'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  invalidate: vi.fn(),
  refreshAll: vi.fn(),
}));

import ReaderPage from '../../routes/articles/[id]/+page.svelte';
import LoginPage from '../../routes/login/+page.svelte';

describe('extractArticleImages', () => {
  it('collects hero and content images without duplicates', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://example.com/hero.jpg',
      content:
        '<p>Text</p><img src="https://example.com/hero.jpg"><img src="https://example.com/second.jpg" alt="An example &amp; illustration">',
    });

    expect(images[1]?.alt).toBe('An example & illustration');
    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/hero.jpg',
      'https://example.com/second.jpg',
    ]);
  });

  it('extracts markdown, relative, lazy-loaded, and protocol-relative image urls', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/articles/123',
      content:
        '![alt](images/one.png) and ![alt](https://cdn.example.com/two.png)<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/img/three.png" alt="Three"><img data-lazy-src="//cdn.example.com/four.png" alt="Four">',
    });

    expect(images.map((image) => image.alt)).toEqual([
      'Three',
      'Four',
      'alt',
      'alt',
    ]);
    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/img/three.png',
      'https://cdn.example.com/four.png',
      'https://example.com/articles/images/one.png',
      'https://cdn.example.com/two.png',
    ]);
  });

  it('decodes escaped html image urls', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: '&lt;img src="https://example.com/escaped.jpg"&gt;',
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/escaped.jpg',
    ]);
  });

  it('requires whitespace or slash after <img and &lt;img and supports quote-aware attributes', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: [
        '<imgx src="https://example.com/not-img.jpg">',
        '&lt;imgx src="https://example.com/not-escaped-img.jpg"&gt;',
        '<IMG/src=\'https://example.com/slash-delim.jpg\' alt="A > B &amp; C < D"/>',
        '&LT;IMG loading="lazy" SRC=&quot;https://example.com/upper-escaped.jpg&quot; ALT=&quot;Upper&quot;&GT;',
      ].join(' '),
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/slash-delim.jpg',
        alt: 'A > B & C < D',
        source: 'content',
      },
      {
        src: 'https://example.com/upper-escaped.jpg',
        alt: 'Upper',
        source: 'content',
      },
    ]);
  });

  it('preserves placeholder fallback priority across src, data-src, data-lazy-src, and data-original', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: [
        '<img src="https://example.com/direct.jpg" data-src="https://example.com/ignored.jpg">',
        '<img src="data:image/png;base64,AAA" data-src="https://example.com/from-data-src.jpg" data-lazy-src="https://example.com/ignored-lazy.jpg">',
        '<img src="blob:https://example.com/123" data-lazy-src="https://example.com/from-lazy-src.jpg" data-original="https://example.com/ignored-original.jpg">',
        '<img src="about:blank" data-original="https://example.com/from-original.jpg">',
        '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
      ].join(''),
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/direct.jpg',
      'https://example.com/from-data-src.jpg',
      'https://example.com/from-lazy-src.jpg',
      'https://example.com/from-original.jpg',
    ]);
  });

  it('extracts markdown images with optional titles and recovers cleanly from unclosed delimiters', () => {
    const content = [
      '&lt;img src="https://example.com/unclosed-line-one.jpg"',
      '&lt;img src="https://example.com/line-two.jpg" alt="Line Two"&gt;',
      '<img data-broken <img src="https://example.com/restarted.jpg" alt="Restarted">',
      '![Titled &amp; Quoted](https://example.com/titled.png " Diagram title ")',
      '![EmptyTitle](https://example.com/empty-title.png "")',
      '![unclosed-bracket without close',
      `${'![prefix'.repeat(200)}] ![AfterBracket](https://example.com/after-bracket.png)`,
      '<img src="https://example.com/unclosed-eof.jpg"',
    ].join('\n');

    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content,
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/line-two.jpg',
        alt: 'Line Two',
        source: 'content',
      },
      {
        src: 'https://example.com/restarted.jpg',
        alt: 'Restarted',
        source: 'content',
      },
      {
        src: 'https://example.com/titled.png',
        alt: 'Titled & Quoted',
        source: 'content',
      },
      {
        src: 'https://example.com/empty-title.png',
        alt: 'EmptyTitle',
        source: 'content',
      },
      {
        src: 'https://example.com/after-bracket.png',
        alt: 'AfterBracket',
        source: 'content',
      },
    ]);
  });

  it('shares linear first-image lookup via extractFirstContentImageSrc and deduplicates reader hero SSR', () => {
    expect(extractFirstContentImageSrc(null)).toBeNull();
    expect(extractFirstContentImageSrc('')).toBeNull();
    expect(
      extractFirstContentImageSrc(
        '<imgx src="https://example.com/nope.jpg"><img src="data:image/gif;base64,AAA" data-original="/images/lead.jpg">',
      ),
    ).toBe('/images/lead.jpg');
    expect(
      extractFirstContentImageSrc(
        'Lead paragraph ![Hero](https://example.com/lead.png "Hero title") and ![Second](https://example.com/second.png)',
      ),
    ).toBe('https://example.com/lead.png');

    mockPage.url = new URL('http://127.0.0.1/articles/art-dedup');
    const duplicateHeroRender = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-dedup',
            url: 'https://publisher.example/posts/1',
            title: 'Duplicate Hero Story',
            image_url: 'https://cdn.publisher.example/media/hero.jpg?w=1200',
            content:
              '<p><img src="https://cdn.publisher.example/media/hero.jpg?w=640" alt="Hero alt"></p><p>Body text</p>',
          },
        },
      },
    });
    expect(duplicateHeroRender.body).not.toContain(
      'aria-label="Open article image"',
    );

    const distinctHeroRender = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-distinct',
            url: 'https://publisher.example/posts/2',
            title: 'Distinct Hero Story',
            image_url: 'https://publisher.example/hero.jpg',
            content:
              '<p><img src="https://publisher.example/diagram.jpg" alt="Diagram"></p>',
          },
        },
      },
    });
    expect(distinctHeroRender.body).toContain(
      'aria-label="Open article image"',
    );
  });

  it('renders GET /articles/[id] in linear time on unclosed &lt;img, ![a, trailing ], and trailing " inputs without stalling concurrent GET /login', async () => {
    const N_SMALL = 6000;
    const N_LARGE = 24000;
    const entityItem = {
      image: 'https://publisher.example/hero.jpg',
      content_html: `<p>${'&lt;img '.repeat(N_LARGE)}</p>`,
    };
    const markdownItem = {
      image: 'https://publisher.example/hero.jpg',
      content_html: `<p>${'![a'.repeat(N_LARGE)}</p>`,
    };
    const entityItemSmall = `<p>${'&lt;img '.repeat(N_SMALL)}</p>`;
    const markdownItemSmall = `<p>${'![a'.repeat(N_SMALL)}</p>`;
    const trailingBracketLarge = `<p>${'![a'.repeat(N_LARGE)}]</p>`;
    const trailingQuoteLarge = `<p>${'![a](x'.repeat(N_LARGE)} "</p>`;

    for (const adversarial of [trailingBracketLarge, trailingQuoteLarge]) {
      const start = performance.now();
      expect(extractFirstContentImageSrc(adversarial)).toBeNull();
      expect(
        extractArticleImages({
          articleUrl: 'https://publisher.example/post',
          heroUrl: 'https://publisher.example/hero.jpg',
          content: adversarial,
        }).map((img) => img.src),
      ).toEqual(['https://publisher.example/hero.jpg']);
      expect(performance.now() - start).toBeLessThan(150);
    }

    const testDb = createTestDb('feed-me-maybe-article-images-redos-');
    try {
      const { load: loadArticle } =
        await import('../../routes/articles/[id]/+page.server');
      const { load: loadLogin } =
        await import('../../routes/login/+page.server');

      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, {
        id: 'feed-redos',
        title: 'ReDoS Regression Feed',
        now,
      });

      const fixtures = [
        { id: 'entity-small', content: entityItemSmall },
        { id: 'entity-large', content: entityItem.content_html },
        { id: 'markdown-small', content: markdownItemSmall },
        { id: 'markdown-large', content: markdownItem.content_html },
      ];

      for (const item of fixtures) {
        insertTestArticle(db, {
          id: item.id,
          feedId,
          url: `https://publisher.example/posts/${item.id}`,
          title: `Story ${item.id}`,
          summary: 'Short summary',
          content: item.content,
          imageUrl: entityItem.image,
          now,
        });
      }

      const server = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET' && reqUrl.pathname === '/login') {
          const data = await loadLogin({
            cookies: { get: () => undefined },
            url: reqUrl,
          } as unknown as Parameters<typeof loadLogin>[0]);
          const rendered = render(LoginPage, {
            props: { data: data as never, form: null },
          });
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(rendered.body);
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname.startsWith('/articles/')) {
          const id = reqUrl.pathname.slice('/articles/'.length);
          mockPage.url = reqUrl;
          const data = await loadArticle({
            params: { id },
            locals: { sessionId: 'sess-redos' },
            url: reqUrl,
          } as unknown as Parameters<typeof loadArticle>[0]);
          const rendered = render(ReaderPage, {
            props: { data: data as never },
          });
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(rendered.body);
          return;
        }

        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      try {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;

        const requestPath = (pathname: string) =>
          new Promise<{ statusCode?: number; elapsedMs: number; body: string }>(
            (resolve, reject) => {
              const startedAt = performance.now();
              const req = http.get(
                `http://127.0.0.1:${port}${pathname}`,
                (res) => {
                  const chunks: Buffer[] = [];
                  res.on('data', (chunk: Buffer) => chunks.push(chunk));
                  res.on('end', () => {
                    resolve({
                      statusCode: res.statusCode,
                      elapsedMs: performance.now() - startedAt,
                      body: Buffer.concat(chunks).toString('utf8'),
                    });
                  });
                },
              );
              req.on('error', reject);
            },
          );

        // Warm up JIT and Svelte SSR
        await requestPath('/articles/entity-small');
        await requestPath('/articles/markdown-small');
        await requestPath('/login');

        const median = (values: number[]) =>
          [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

        for (const kind of ['entity', 'markdown'] as const) {
          const smallSamples: number[] = [];
          const largeSamples: number[] = [];

          for (let run = 0; run < 5; run += 1) {
            const smallRes = await requestPath(`/articles/${kind}-small`);
            expect(smallRes.statusCode).toBe(200);
            expect(smallRes.body).toContain('aria-label="Open article image"');
            expect(smallRes.elapsedMs).toBeLessThan(150);
            smallSamples.push(smallRes.elapsedMs);

            const largeRes = await requestPath(`/articles/${kind}-large`);
            expect(largeRes.statusCode).toBe(200);
            expect(largeRes.body).toContain('aria-label="Open article image"');
            expect(largeRes.elapsedMs).toBeLessThan(150);
            largeSamples.push(largeRes.elapsedMs);
          }

          const ratio =
            median(largeSamples) / Math.max(median(smallSamples), 1);
          expect(ratio).toBeLessThan(8);
        }

        for (const kind of ['entity', 'markdown'] as const) {
          const [articleRes, loginRes] = await Promise.all([
            requestPath(`/articles/${kind}-large`),
            requestPath('/login'),
          ]);

          expect(articleRes.statusCode).toBe(200);
          expect(articleRes.elapsedMs).toBeLessThan(150);
          expect(loginRes.statusCode).toBe(200);
          expect(loginRes.elapsedMs).toBeLessThan(150);
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    } finally {
      testDb.cleanup();
    }
  });
});
