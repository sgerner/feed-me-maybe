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

import KeyboardShortcuts from '#lib/components/KeyboardShortcuts.svelte';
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
          : openMode === 'iframe'
            ? 'Iframe mode'
            : openMode === 'archive'
              ? 'Archive mode'
              : 'Reader mode';

      const openModeGroup = document.querySelector(
        '#reader-more-actions [role="group"][aria-label="Open mode"]',
      );
      expect(openModeGroup).not.toBeNull();
      expect(openModeGroup?.getAttribute('class')).toContain('grid-cols-2');

      for (const label of [
        'Reader mode',
        'Iframe mode',
        'Proxy mode',
        'Archive mode',
      ]) {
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

      if (openMode === 'iframe' || openMode === 'proxy') {
        const recoveryRegion = document.querySelector(
          '[role="region"][aria-label="Blocked frame recovery"]',
        );
        expect(recoveryRegion).not.toBeNull();
        expect(
          recoveryRegion?.querySelectorAll('a[aria-label$=" mode"]').length,
        ).toBe(4);
        expect(
          recoveryRegion
            ?.querySelector(`a[aria-label="${expectedActiveLabel}"]`)
            ?.getAttribute('aria-current'),
        ).toBe('page');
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
    const proxyRecoveryBar = proxyDoc.querySelector(
      '[role="region"][aria-label="Blocked frame recovery"]',
    );
    expect(proxyRecoveryBar).not.toBeNull();
    expect(
      proxyRecoveryBar?.querySelector(
        'button[aria-label="Dismiss frame notice"]',
      ),
    ).not.toBeNull();
    expect(
      proxyRecoveryBar
        ?.querySelector('a[aria-label="Proxy mode"]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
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

  it('matches mode-specific o and d shortcut descriptions and omits reader-prose-only keys in embedded views', () => {
    const appHelp = render(KeyboardShortcuts, {
      props: { open: true, reader: true, readerMode: 'app' },
    }).body;
    expect(appHelp).toContain('Open original source in new tab');
    expect(appHelp).toContain('Page down or go to next article');
    expect(appHelp).toContain('Page up in article');
    expect(appHelp).toContain('Fetch or refresh full article text');
    expect(appHelp).toContain('Toggle table of contents');
    expect(appHelp).toContain('Next search match');
    expect(appHelp).toContain('Previous search match');
    expect(appHelp).toContain('Listen, pause, or resume speech');
    expect(appHelp).toContain('Send this article to external service');

    const archiveHelp = render(KeyboardShortcuts, {
      props: {
        open: true,
        reader: true,
        readerMode: 'archive',
      },
    }).body;
    expect(archiveHelp).toContain('Open archived source in new tab');
    expect(archiveHelp).toContain('Page down or go to next article');
    expect(archiveHelp).toContain('Page up in article');
    expect(archiveHelp).toContain('Fetch or refresh archived snapshot');
    expect(archiveHelp).toContain('Toggle table of contents');
    expect(archiveHelp).toContain('Next search match');
    expect(archiveHelp).toContain('Previous search match');
    expect(archiveHelp).toContain('Listen, pause, or resume speech');
    expect(archiveHelp).toContain('Send this article to external service');

    for (const embeddedMode of ['iframe', 'proxy'] as const) {
      const embeddedHelp = render(KeyboardShortcuts, {
        props: {
          open: true,
          reader: true,
          readerMode: embeddedMode,
        },
      }).body;
      expect(embeddedHelp).toContain('Open original source in new tab');
      expect(embeddedHelp).toContain('Send this article to external service');
      expect(embeddedHelp).not.toContain('Page down or go to next article');
      expect(embeddedHelp).not.toContain('Page up in article');
      expect(embeddedHelp).not.toContain('Fetch or refresh');
      expect(embeddedHelp).not.toContain('Toggle table of contents');
      expect(embeddedHelp).not.toContain('Next search match');
      expect(embeddedHelp).not.toContain('Previous search match');
      expect(embeddedHelp).not.toContain('Listen, pause, or resume speech');
    }
  });

  it('disables Proxy and Archive mode links with offline hint while keeping Reader active on synthetic offline fallback', () => {
    for (const openMode of ['archive', 'iframe'] as const) {
      mockPage.url = new URL(
        `http://localhost/articles/art-off?mode=${openMode}&from=%2Finbox`,
      );
      const { body } = render(ReaderPage, {
        props: {
          data: {
            offlineFallback: true,
            effectiveMode: 'app',
            article: {
              id: 'art-off',
              url: 'https://example.com/off-story',
              title: 'Offline Reader Mode Guard Test',
              content: '<p>Stored offline body</p>',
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
        expect(hasExactVisibleLabelPrefix(ariaLabel, visibleText)).toBe(true);
      }

      const hint = document.querySelector('#reader-offline-mode-hint');
      expect((hint?.textContent ?? '').replace(/\s+/g, ' ').trim()).toContain(
        'Proxy and Archive require a connection — server extraction is unavailable offline.',
      );

      const readerLink = document.querySelector(
        '#reader-more-actions a[aria-label="Reader mode"]',
      );
      const proxyLink = document.querySelector(
        '#reader-more-actions a[aria-label="Proxy mode"]',
      );
      const archiveLink = document.querySelector(
        '#reader-more-actions a[aria-label="Archive mode"]',
      );

      expect(readerLink?.hasAttribute('aria-disabled')).toBe(false);
      if (openMode === 'archive') {
        expect(readerLink?.getAttribute('aria-current')).toBe('page');
      }
      expect(proxyLink?.getAttribute('aria-disabled')).toBe('true');
      expect(proxyLink?.getAttribute('aria-describedby')).toBe(
        'reader-offline-mode-hint',
      );
      expect(archiveLink?.getAttribute('aria-disabled')).toBe('true');
      expect(archiveLink?.getAttribute('aria-describedby')).toBe(
        'reader-offline-mode-hint',
      );

      if (openMode === 'iframe') {
        const recoveryBar = document.querySelector(
          '[role="region"][aria-label="Blocked frame recovery"]',
        );
        expect(recoveryBar).not.toBeNull();
        expect(
          recoveryBar
            ?.querySelector('a[aria-label="Proxy mode"]')
            ?.getAttribute('aria-disabled'),
        ).toBe('true');
        expect(
          recoveryBar
            ?.querySelector('a[aria-label="Archive mode"]')
            ?.getAttribute('aria-disabled'),
        ).toBe('true');
      }
    }
  });

  it('renders three-state source switcher, linked feed badge with F shortcut, KeyboardShortcuts F entry, and Edit CSS selectors link on selector errors', () => {
    const appHelp = render(KeyboardShortcuts, {
      props: { open: true, reader: true, readerMode: 'app' },
    }).body;
    expect(appHelp).toContain('Open parent feed');

    mockPage.url = new URL('http://localhost/articles/art-sources?mode=app');
    const { body } = render(ReaderPage, {
      props: {
        data: {
          effectiveMode: 'app',
          archiveFailed: false,
          article: {
            id: 'art-sources',
            feed_id: 'feed-42',
            feed_title: 'Engineering Blog',
            url: 'https://example.com/sources',
            title: 'Multi-Source Article',
            summary: 'Short 500-char plain summary.',
            feed_content:
              '<p>Full sanitized <strong>Feed HTML</strong> with rich markup.</p>',
            content: '<p>Extracted publisher full text body.</p>',
            archive_content: '<p>Archived mirror snapshot body.</p>',
            archive_title: 'Archived Mirror Headline',
            archive_url: 'https://archive.ph/sources-1',
            body_origin: 'crawled',
          },
        },
      },
    });
    const doc = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    ).document;

    const feedBadgeLink = doc.querySelector('a[href="/feeds/feed-42"]');
    expect(feedBadgeLink).not.toBeNull();
    expect(feedBadgeLink?.textContent).toContain('Engineering Blog');
    expect(feedBadgeLink?.querySelector('kbd')?.textContent?.trim()).toBe('F');

    const tabs = Array.from(
      doc.querySelectorAll(
        '[role="tablist"][aria-label="Article content source"] [role="tab"]',
      ),
    ).map((el) => ({
      text: el.textContent?.trim(),
      selected: el.getAttribute('aria-selected'),
    }));
    expect(tabs).toEqual([
      { text: 'Feed HTML', selected: 'false' },
      { text: 'Full text', selected: 'true' },
      { text: 'Archive', selected: 'false' },
    ]);

    // Archive failure banner links to feed CSS selector settings
    mockPage.url = new URL(
      'http://localhost/articles/art-arch-err?mode=archive',
    );
    const errDoc = parseHTML(
      `<!doctype html><html><body>${
        render(ReaderPage, {
          props: {
            data: {
              effectiveMode: 'archive',
              archiveFailed: true,
              article: {
                id: 'art-arch-err',
                feed_id: 'feed-99',
                feed_title: 'Paywalled News',
                url: 'https://example.com/paywalled',
                title: 'Paywalled Story',
                feed_content: '<p>Saved feed HTML fallback.</p>',
                content: '<p>Saved feed HTML fallback.</p>',
                body_origin: 'summary',
              },
            },
          },
        }).body
      }</body></html>`,
    ).document;
    const editCssLink = errDoc.querySelector(
      'a[href="/feeds/feed-99?settings=1#feed-css-selector-help"]',
    );
    expect(editCssLink).not.toBeNull();
    expect(editCssLink?.textContent?.trim()).toBe('Edit CSS selectors');
  });
});
