import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { extractArticleImages } from '#lib/utils/article-images.ts';
import {
  renderContent,
  resolveReaderAnchorFocusTarget,
} from '#lib/utils/format.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/articles/art-1'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  refreshAll: vi.fn(),
}));

import ReaderPage from './+page.svelte';

describe('Reader mode switches WCAG 2.5.3 label-in-name across open modes', () => {
  beforeEach(() => {
    mockPage.url = new URL('http://localhost/articles/art-1');
  });

  it.each(['app', 'archive', 'iframe', 'proxy'] as const)(
    'exposes visible-label-prefixed accessible names in %s mode',
    (openMode) => {
      mockPage.url = new URL(
        `http://localhost/articles/art-1?mode=${openMode}&from=%2Finbox`,
      );
      const { body } = render(ReaderPage, {
        props: {
          data: {
            article: {
              id: 'art-1',
              url: 'https://example.com/post',
              title: 'Embedded and Archive Mode Test',
              content: '<p>Full body text</p>',
              saved: false,
              read: false,
              thumbs_up: false,
              thumbs_down: false,
              hidden: false,
              explicitly_hidden: false,
            },
          },
        },
      });

      const { document } = parseHTML(
        `<!doctype html><html><body>${body}</body></html>`,
      );

      for (const el of document.querySelectorAll('button, a, summary')) {
        const ariaLabel = el.getAttribute('aria-label');
        if (!ariaLabel) continue;
        const clone = el.cloneNode(true) as HTMLElement;
        for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
          hidden.remove();
        }
        const visibleText = (clone.textContent ?? '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!visibleText) continue;
        expect(
          hasExactVisibleLabelPrefix(ariaLabel, visibleText),
          `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}" in ${openMode} mode`,
        ).toBe(true);
      }

      expect(
        document.querySelector('button[aria-label="Share article"]'),
      ).not.toBeNull();

      const expectedActiveLabel =
        openMode === 'proxy'
          ? 'Proxy mode'
          : openMode === 'archive'
            ? 'Archive mode'
            : openMode === 'app'
              ? 'Reader mode'
              : null;

      for (const label of ['Reader mode', 'Proxy mode', 'Archive mode']) {
        const link = document.querySelector(
          `#reader-more-actions a[aria-label="${label}"]`,
        );
        expect(link).not.toBeNull();
        expect(link?.getAttribute('href')).toContain('from=%2Finbox');
        if (label === expectedActiveLabel) {
          expect(link?.getAttribute('aria-current')).toBe('page');
        } else {
          expect(link?.hasAttribute('aria-current')).toBe(false);
        }
      }

      if (openMode === 'iframe') {
        const recoveryRegion = document.querySelector(
          '[role="region"][aria-label="Blocked frame recovery"]',
        );
        expect(recoveryRegion).not.toBeNull();
        expect(
          recoveryRegion?.querySelectorAll('a[aria-label$=" mode"]').length,
        ).toBe(3);
      }
    },
  );

  it('exposes frame escape controls in iframe/proxy modes and stored archive fast-path vs fallback status in archive mode', () => {
    mockPage.url = new URL(
      'http://localhost/articles/art-frame?mode=iframe&from=%2Fsaved',
    );
    const iframeRender = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-frame',
            url: 'https://example.com/blocked-story',
            title: 'Frame Recovery Story',
            content: '<p>Stored body</p>',
          },
        },
      },
    });
    const iframeDoc = parseHTML(
      `<!doctype html><html><body>${iframeRender.body}</body></html>`,
    ).document;
    const embeddedContainer = iframeDoc.querySelector(
      '[data-embedded-container]',
    );
    expect(embeddedContainer?.getAttribute('class')).toContain(
      'top-[env(safe-area-inset-top)]',
    );
    const recoveryBar = iframeDoc.querySelector(
      '[role="region"][aria-label="Blocked frame recovery"]',
    );
    expect(recoveryBar).not.toBeNull();
    expect(
      recoveryBar?.querySelector('button[aria-label="Dismiss frame notice"]'),
    ).not.toBeNull();
    const loadingStatus = iframeDoc.querySelector('[role="status"]');
    expect(loadingStatus?.textContent).toContain('Loading Article...');
    expect(loadingStatus?.querySelector('button')?.textContent?.trim()).toBe(
      'Dismiss',
    );

    mockPage.url = new URL(
      'http://localhost/articles/art-frame?mode=proxy&from=%2Fsaved',
    );
    const proxyRender = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-frame',
            url: 'https://example.com/blocked-story',
            title: 'Frame Recovery Story',
            content: '<p>Stored body</p>',
          },
        },
      },
    });
    const proxyDoc = parseHTML(
      `<!doctype html><html><body>${proxyRender.body}</body></html>`,
    ).document;
    expect(
      proxyDoc.querySelector(
        '[role="region"][aria-label="Blocked frame recovery"]',
      ),
    ).toBeNull();
    expect(proxyDoc.querySelector('iframe')?.getAttribute('src')).toContain(
      '/api/proxy?url=https%3A%2F%2Fexample.com%2Fblocked-story',
    );

    mockPage.url = new URL(
      'http://localhost/articles/art-arch-fast?mode=archive&from=%2Fsaved',
    );
    const storedArchDoc = parseHTML(
      `<!doctype html><html><body>${
        render(ReaderPage, {
          props: {
            data: {
              archiveFailed: false,
              article: {
                id: 'art-arch-fast',
                url: 'https://example.com/arch-story',
                title: 'Cached Archive Fast Path',
                summary: 'Short teaser',
                content:
                  '<p>Stored full archive text reused immediately without network calls.</p>',
              },
            },
          },
        }).body
      }</body></html>`,
    ).document;
    expect(storedArchDoc.body.textContent).toContain(
      'Stored full archive text reused immediately without network calls.',
    );
    expect(storedArchDoc.body.textContent).not.toContain(
      'Archived snapshot was unavailable',
    );

    const fallbackArchDoc = parseHTML(
      `<!doctype html><html><body>${
        render(ReaderPage, {
          props: {
            data: {
              archiveFailed: true,
              article: {
                id: 'art-arch-fast',
                url: 'https://example.com/arch-story',
                title: 'Cached Archive Fast Path',
                summary: 'Short teaser',
                content: '<p>Short teaser</p>',
              },
            },
          },
        }).body
      }</body></html>`,
    ).document;
    expect(
      (fallbackArchDoc.body.textContent ?? '').replace(/\s+/g, ' '),
    ).toContain(
      'Archived snapshot was unavailable or shorter than stored text; showing saved feed content instead.',
    );
  });

  it('preserves #275 lightbox extraction and #229 linkless anchor fragment focus across archive reader and cached-article rendering', () => {
    const richArchivedHtml = [
      '<h2 id="overview">Overview</h2>',
      '<p>Inline chart <img src="https://example.com/chart-hd.png" alt="Latency histogram"> and linked badge <a href="https://example.com/report"><img src="https://example.com/badge.png" alt="Report link"></a>.</p>',
      '<p>Claim <a id="fnref-1" href="#fn-1">[1]</a></p>',
      '<p><a name="fn-1"></a><a id="back-fn-1" href="#fnref-1">↩</a> Footnote text.</p>',
    ].join('');

    const images = extractArticleImages({
      articleUrl: 'https://example.com/arch-story',
      heroUrl: 'https://example.com/hero.jpg',
      content: richArchivedHtml,
    });
    expect(
      images.map((img) => ({ src: img.src, linkHref: img.linkHref })),
    ).toEqual([
      { src: 'https://example.com/hero.jpg', linkHref: undefined },
      { src: 'https://example.com/chart-hd.png', linkHref: undefined },
      {
        src: 'https://example.com/badge.png',
        linkHref: 'https://example.com/report',
      },
    ]);

    mockPage.url = new URL(
      'http://localhost/articles/art-arch-rich?mode=archive',
    );
    const readerDoc = parseHTML(
      `<!doctype html><html><body>${
        render(ReaderPage, {
          props: {
            data: {
              archiveFailed: false,
              article: {
                id: 'art-arch-rich',
                url: 'https://example.com/arch-story',
                title: 'Rich Archive Story',
                image_url: 'https://example.com/hero.jpg',
                content: richArchivedHtml,
              },
            },
          },
        }).body
      }</body></html>`,
    ).document;

    expect(
      readerDoc.querySelector('button[aria-label="Open article image"]'),
    ).not.toBeNull();

    const cachedHtml = renderContent(
      richArchivedHtml,
      'https://example.com/arch-story',
    );
    const cachedDoc = parseHTML(
      `<!doctype html><html><body><div class="prose-glass">${cachedHtml}</div></body></html>`,
    ).document;

    const rawTarget = cachedDoc.querySelector(
      '#user-content-fn-1',
    ) as HTMLElement;
    expect(rawTarget).not.toBeNull();
    expect(rawTarget.hasAttribute('href')).toBe(false);

    const resolvedFocus = resolveReaderAnchorFocusTarget(rawTarget);
    expect(resolvedFocus?.id).toBe('user-content-back-fn-1');
    expect(resolvedFocus?.hasAttribute('href')).toBe(true);

    // Cached entry point (+layout.svelte offline dialog) wires renderContent + resolveReaderAnchorFocusTarget
    const layoutSource = readFileSync(
      join(process.cwd(), 'src/routes/+layout.svelte'),
      'utf8',
    );
    expect(layoutSource).toContain('renderContent(');
    expect(layoutSource).toContain('resolveReaderAnchorFocusTarget(');

    // Omitting ?mode= honors pageData.effectiveMode (#226 contract)
    mockPage.url = new URL('http://localhost/articles/art-eff-archive');
    const effectiveArchiveDoc = parseHTML(
      `<!doctype html><html><body>${
        render(ReaderPage, {
          props: {
            data: {
              effectiveMode: 'archive',
              archiveFailed: false,
              article: {
                id: 'art-eff-archive',
                url: 'https://example.com/eff-story',
                title: 'Effective Archive Story',
                content: '<p>Stored body via effectiveMode</p>',
              },
            },
          },
        }).body
      }</body></html>`,
    ).document;
    expect(
      effectiveArchiveDoc
        .querySelector('#reader-more-actions a[aria-label="Archive mode"]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
  });

  it.each(['app', 'archive', 'iframe', 'proxy'] as const)(
    'honors server-resolved data.effectiveMode=%s when ?mode= query param is omitted',
    (serverEffectiveMode) => {
      mockPage.url = new URL('http://localhost/articles/art-1?from=%2Fsaved');
      const { body } = render(ReaderPage, {
        props: {
          data: {
            article: {
              id: 'art-1',
              url: 'https://example.com/post',
              title: 'Server Effective Mode Fallback Test',
              content: '<p>Stored full body text</p>',
              archive_url: 'https://archive.is/snap-1',
              saved: true,
              read: true,
              thumbs_up: false,
              thumbs_down: false,
              hidden: false,
              explicitly_hidden: false,
            },
            effectiveMode: serverEffectiveMode,
            archiveFailed: false,
          },
        },
      });

      const { document } = parseHTML(
        `<!doctype html><html><body>${body}</body></html>`,
      );

      if (serverEffectiveMode === 'iframe' || serverEffectiveMode === 'proxy') {
        const iframe = document.querySelector('iframe');
        expect(iframe).not.toBeNull();
        expect(iframe?.getAttribute('src')).toBe(
          serverEffectiveMode === 'proxy'
            ? '/api/proxy?url=https%3A%2F%2Fexample.com%2Fpost'
            : 'https://example.com/post',
        );
        const container = document.querySelector('[data-embedded-container]');
        expect(container?.getAttribute('class')).toContain(
          'top-[env(safe-area-inset-top)]',
        );
      } else {
        expect(document.querySelector('iframe')).toBeNull();
        const sourceLink = document.querySelector(
          `#reader-more-actions a[aria-label="${
            serverEffectiveMode === 'archive'
              ? 'Source (archived)'
              : 'Source (original)'
          }"]`,
        );
        expect(sourceLink?.getAttribute('href')).toBe(
          serverEffectiveMode === 'archive'
            ? 'https://archive.is/snap-1'
            : 'https://example.com/post',
        );
      }
    },
  );
});
