import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-print-1'),
    params: { id: 'art-print-1' },
    data: {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      pinnedSearches: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    } as Record<string, unknown>,
  },
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);

import ArticlePage from './+page.svelte';

function makeArticleData(
  articleOverrides: Record<string, unknown> = {},
  dataOverrides: Record<string, unknown> = {},
) {
  return {
    article: {
      id: 'art-print-1',
      url: 'https://example.com/posts/print-article',
      title: 'Printable Longform Article',
      author: 'Ada Lovelace',
      feed_title: 'Systems Journal',
      published_at: Date.UTC(2026, 4, 10, 12, 0, 0),
      image_url: null,
      summary: 'Fallback summary paragraph.',
      content:
        '<h2>Section One</h2><p>Printable body paragraph with enough text.</p>' +
        '<pre><code class="language-ts">const printable = true;\n</code></pre>',
      full_text: null,
      archive_content: null,
      saved: false,
      read: false,
      thumbs_up: false,
      thumbs_down: false,
      hidden: false,
      explicitly_hidden: false,
      ...articleOverrides,
    },
    neighbors: { previous: null, next: null },
    mode: 'app',
    isOffline: false,
    ...dataOverrides,
  };
}

function clearAllToasts(): void {
  for (const toast of [...getToasts()]) {
    removeToast(toast.id);
  }
}

describe('reader Print / Save as PDF action', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let originalDomParser: typeof globalThis.DOMParser | undefined;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    clearAllToasts();
    originalDomParser = globalThis.DOMParser;
    class LinkedomDOMParser {
      parseFromString(html: string): Document {
        return parseHTML(html).document as unknown as Document;
      }
    }
    vi.stubGlobal(
      'DOMParser',
      LinkedomDOMParser as unknown as typeof globalThis.DOMParser,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ),
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearAllToasts();
    if (originalDomParser) {
      vi.stubGlobal('DOMParser', originalDomParser);
    }
    domEnv.cleanup();
  });

  it('closes #reader-more-actions before window.print() and restores focus to summary afterward', async () => {
    let menuOpenWhenPrintCalled: boolean | null = null;
    let summaryFocusedBeforePrint = false;
    let summaryFocusSpy: ReturnType<typeof vi.spyOn> | null = null;
    const printMock = vi.fn(() => {
      const moreEl =
        domEnv.container.querySelector<HTMLDetailsElement>(
          '[data-reader-more]',
        );
      menuOpenWhenPrintCalled = moreEl?.open ?? null;
      summaryFocusedBeforePrint = (summaryFocusSpy?.mock.calls.length ?? 0) > 0;
    });
    vi.stubGlobal('print', printMock);
    (domEnv.window as unknown as { print: typeof printMock }).print = printMock;

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() as never },
    });
    flushSync();
    await tick();

    expect(
      domEnv.container.querySelector('[data-reader-container]'),
    ).not.toBeNull();
    expect(
      domEnv.container.querySelector('[data-reader-toolbar]'),
    ).not.toBeNull();
    expect(domEnv.container.querySelector('[data-reader-body]')).not.toBeNull();

    const moreDetails =
      domEnv.container.querySelector<HTMLDetailsElement>('[data-reader-more]');
    expect(moreDetails).not.toBeNull();
    const summaryEl = moreDetails!.querySelector('summary');
    expect(summaryEl).not.toBeNull();
    summaryFocusSpy = vi.spyOn(summaryEl!, 'focus');

    moreDetails!.open = true;

    const printBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#reader-more-actions [data-reader-print]',
    );
    expect(printBtn).not.toBeNull();
    expect(printBtn!.getAttribute('aria-label')).toBe('Print / Save as PDF');
    expect(printBtn!.getAttribute('aria-disabled')).toBe('false');

    printBtn!.click();
    await tick();

    expect(printMock).toHaveBeenCalledTimes(1);
    expect(menuOpenWhenPrintCalled).toBe(false);
    expect(summaryFocusedBeforePrint).toBe(false);
    expect(moreDetails!.open).toBe(false);
    expect(summaryFocusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(domEnv.document.activeElement).toBe(summaryEl);
  });

  it('enables print when falling back to article.summary without body content', async () => {
    const printMock = vi.fn();
    vi.stubGlobal('print', printMock);
    (domEnv.window as unknown as { print: typeof printMock }).print = printMock;

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({
          content: null,
          summary: 'Summary fallback text for printing.',
        }) as never,
      },
    });
    flushSync();
    await tick();

    const printBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#reader-more-actions [data-reader-print]',
    );
    expect(printBtn).not.toBeNull();
    expect(printBtn!.getAttribute('aria-disabled')).toBe('false');

    printBtn!.click();
    await tick();

    expect(printMock).toHaveBeenCalledTimes(1);
  });

  it('disables print and blocks invocation when reader is in iframe or proxy mode', async () => {
    for (const mode of ['iframe', 'proxy'] as const) {
      const printMock = vi.fn();
      vi.stubGlobal('print', printMock);
      (domEnv.window as unknown as { print: typeof printMock }).print =
        printMock;

      mounted = mount(ArticlePage, {
        target: domEnv.container,
        props: {
          data: makeArticleData({}, { effectiveMode: mode }) as never,
        },
      });
      flushSync();
      await tick();

      expect(
        domEnv.container.querySelector('[data-embedded-container]'),
      ).not.toBeNull();

      const printBtn = domEnv.container.querySelector<HTMLButtonElement>(
        '#reader-more-actions [data-reader-print]',
      );
      expect(printBtn).not.toBeNull();
      expect(printBtn!.getAttribute('aria-disabled')).toBe('true');

      printBtn!.click();
      await tick();
      expect(printMock).not.toHaveBeenCalled();

      const keyEvent = new domEnv.window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      printBtn!.dispatchEvent(keyEvent);
      expect(keyEvent.defaultPrevented).toBe(true);
      expect(printMock).not.toHaveBeenCalled();

      await unmount(mounted);
      mounted = null;
    }
  });

  it('disables print and blocks invocation when article has no printable body or summary', async () => {
    const printMock = vi.fn();
    vi.stubGlobal('print', printMock);
    (domEnv.window as unknown as { print: typeof printMock }).print = printMock;

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({
          title: 'Title Only Without Body',
          content: null,
          full_text: null,
          archive_content: null,
          summary: null,
        }) as never,
      },
    });
    flushSync();
    await tick();

    const printBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#reader-more-actions [data-reader-print]',
    );
    expect(printBtn).not.toBeNull();
    expect(printBtn!.getAttribute('aria-disabled')).toBe('true');

    printBtn!.click();
    await tick();
    expect(printMock).not.toHaveBeenCalled();
  });
});

describe('global print stylesheet in src/app.css', () => {
  const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
  const printBlockStart = appCss.indexOf('@media print');
  const printBlock = printBlockStart >= 0 ? appCss.slice(printBlockStart) : '';

  it('defines an @page rule with print margins', () => {
    expect(appCss).toMatch(/@page\s*\{[\s\S]*?margin:\s*[^;]+;/);
  });

  it('unlocks height and overflow on shell wrappers and #main-content in @media print', () => {
    expect(printBlock).not.toBe('');
    expect(printBlock).toContain('.h-dvh');
    expect(printBlock).toContain('.overflow-hidden');
    expect(printBlock).toContain('#main-content');
    expect(printBlock).toMatch(/height:\s*auto\s*!important/);
    expect(printBlock).toMatch(/overflow:\s*visible\s*!important/);
  });

  it('hides navigation, ambient, overlay, and reader chrome in @media print', () => {
    const hiddenSelectors = [
      '#app-sidebar',
      '.mobile-core-nav',
      '.mobile-status-strip',
      '.cinematic-bg',
      '.audio-mini-player',
      '.reader-action-bar',
      '.app-toasts',
      '.skip-link',
      '[data-pwa-banner]',
      '[data-reader-toolbar]',
      '[data-search-match-bar]',
      '[data-reader-return-pill]',
      '[data-reader-swipe-hint]',
      '[data-reader-progress-bar]',
      '[data-reader-progress-pill]',
      '.reader-code-header',
      '.article-image-placeholder',
      "[data-reader-image-placeholder='true']",
      '.reader-highlight-actions',
      '.reader-highlight-editor-inline',
    ];
    for (const selector of hiddenSelectors) {
      expect(printBlock).toContain(selector);
    }
    expect(printBlock).toMatch(/display:\s*none\s*!important/);
  });

  it('resets dark mode and reader surface themes to high-contrast black on white', () => {
    expect(printBlock).toContain("html[data-mode='dark']");
    expect(printBlock).toContain('.reader-article.glass-card');
    expect(printBlock).toContain('.prose-glass');
    expect(printBlock).toContain("data-reader-surface-theme='dark'");
    expect(printBlock).toContain("data-reader-surface-theme='light'");
    expect(printBlock).toContain("data-reader-surface-theme='sepia'");
    expect(printBlock).toContain("data-reader-surface-theme='high-contrast'");
    expect(printBlock).toMatch(/background-color:\s*#ffffff\s*!important/);
    expect(printBlock).toMatch(/color:\s*#000000\s*!important/);

    const surfaceThemeRuleMatch = printBlock.match(
      /\.reader-article\.glass-card,\s*\.reader-article\.glass-card\[data-reader-surface-theme\][\s\S]*?\{([\s\S]*?)\}/,
    );
    expect(surfaceThemeRuleMatch).not.toBeNull();
    const surfaceThemeBody = surfaceThemeRuleMatch![1];
    for (const token of [
      '--fmm-accent-secondary: #111111;',
      '--color-surface-50: #000000;',
      '--color-surface-950: #ffffff;',
      '--color-primary-200: #111111;',
      '--color-primary-500: #111111;',
    ]) {
      expect(surfaceThemeBody).toContain(token);
    }
  });

  it('configures layout unlock, tables, pagination, code blocks, active highlights, and TTS print resets', () => {
    expect(printBlock).toMatch(
      /\[data-reader-container\]\s*\{[^}]*max-width:\s*none\s*!important;[^}]*width:\s*100%\s*!important;[^}]*margin:\s*0\s*!important;/,
    );
    expect(printBlock).toMatch(
      /\.reader-article\s*>\s*\[data-reader-body\]\s*\{[^}]*padding:\s*0\s*!important;/,
    );

    expect(printBlock).toMatch(
      /\.prose-glass\s+table\s*\{[^}]*display:\s*table\s*!important;[^}]*width:\s*100%\s*!important;[^}]*overflow:\s*visible\s*!important;/,
    );
    expect(printBlock).toMatch(
      /\.prose-glass\s+thead\s*\{[^}]*display:\s*table-header-group;/,
    );

    expect(printBlock).toMatch(/break-after:\s*avoid/);
    const breakInsideMatch = printBlock.match(
      /([^{}]+)\{\s*break-inside:\s*avoid;\s*page-break-inside:\s*avoid;\s*\}/,
    );
    expect(breakInsideMatch).not.toBeNull();
    const breakInsideSelectors = breakInsideMatch![1];
    expect(breakInsideSelectors).toContain('figure');
    expect(breakInsideSelectors).toContain('img');
    expect(breakInsideSelectors).toContain('.prose-glass tr');
    expect(breakInsideSelectors).not.toContain('pre');
    expect(breakInsideSelectors).not.toContain('blockquote');
    expect(breakInsideSelectors).not.toContain('.reader-code-block');

    expect(printBlock).toMatch(
      /:is\(\[data-reader-surface-theme\]\s+\.prose-glass,\s*\.prose-glass\)\s+\.reader-code-block\s+pre\s*\{[^}]*background:\s*transparent\s*!important;[^}]*border:\s*0\s*!important;/,
    );
    expect(printBlock).toMatch(/white-space:\s*pre-wrap\s*!important/);
    expect(printBlock).toMatch(/max-width:\s*100%\s*!important/);
    expect(printBlock).toContain('mark.reader-highlight');
    expect(printBlock).toMatch(/print-color-adjust:\s*exact\s*!important/);

    expect(printBlock).toMatch(
      /mark\[data-reader-highlight='true'\][\s\S]*?mark\[data-reader-highlight-active='true'\][^{]*\{[^}]*color:\s*#000000\s*!important;[^}]*background:\s*transparent\s*!important;[^}]*box-shadow:\s*none\s*!important;[^}]*outline:\s*none\s*!important;/,
    );
    expect(printBlock).toMatch(
      /\[data-tts-active='true'\][^{]*\{[^}]*background:\s*transparent\s*!important;[^}]*box-shadow:\s*none\s*!important;[^}]*padding-inline:\s*0\s*!important;[^}]*color:\s*#000000\s*!important;/,
    );
  });
});
