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
    url: new URL('http://localhost/articles/art-md-1'),
    params: { id: 'art-md-1' },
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
      id: 'art-md-1',
      url: 'https://example.com/posts/markdown-export?utm_source=rss&id=7',
      title: 'Markdown Export: Deep Dive',
      author: 'Grace Hopper',
      feed_title: 'Engineering Notes',
      published_at: Date.UTC(2026, 4, 10, 12, 0, 0),
      image_url: null,
      summary: 'Fallback **summary** paragraph.',
      content:
        '<h2>Overview</h2><p>Read the <a href="https://example.com/guide?utm_campaign=feed">guide</a>.</p>' +
        '<pre><code class="language-ts">const ok = true;\n</code></pre>',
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

describe('reader Markdown copy and download actions', () => {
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

  it('copies formatted Markdown without leaking reader-code-header DOM wrappers', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      clipboard: { writeText },
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() as never },
    });
    flushSync();
    await tick();

    // Confirm reader enhanced the code block in live DOM.
    expect(
      domEnv.container.querySelector('.reader-code-header'),
    ).not.toBeNull();

    const moreDetails =
      domEnv.container.querySelector<HTMLDetailsElement>('[data-reader-more]');
    expect(moreDetails).not.toBeNull();
    moreDetails!.open = true;

    const copyBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-copy-markdown]',
    );
    expect(copyBtn).not.toBeNull();
    expect(copyBtn!.getAttribute('aria-label')).toBe('Copy as Markdown');
    expect(copyBtn!.getAttribute('aria-disabled')).toBe('false');

    copyBtn!.click();
    await tick();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String((writeText.mock.calls[0] as unknown[])[0]);
    expect(copied).toContain('# Markdown Export: Deep Dive');
    expect(copied).toContain('- Source: Engineering Notes');
    expect(copied).toContain('- Author: Grace Hopper');
    expect(copied).toContain('- Published: 2026-05-10');
    expect(copied).toContain(
      '- URL: https://example.com/posts/markdown-export?id=7',
    );
    expect(copied).toContain('## Overview');
    expect(copied).toContain('[guide](https://example.com/guide)');
    expect(copied).toContain('```ts\nconst ok = true;\n```');
    expect(copied).not.toContain('Copy ts code');
    expect(copied).not.toContain('reader-code-header');

    expect(
      getToasts().some((t) => t.message === 'Copied article as Markdown'),
    ).toBe(true);
    const liveStatus = domEnv.container.querySelector(
      '[data-code-copy-status]',
    );
    expect(liveStatus?.textContent).toContain('Copied article as Markdown');
  });

  it('falls back to formatted article.summary when no body content is available', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      clipboard: { writeText },
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({
          content: null,
          summary: 'Summary with **bold** text.',
        }) as never,
      },
    });
    flushSync();
    await tick();

    const copyBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-copy-markdown]',
    );
    expect(copyBtn).not.toBeNull();
    copyBtn!.click();
    await tick();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String((writeText.mock.calls[0] as unknown[])[0]);
    expect(copied).toContain('# Markdown Export: Deep Dive');
    expect(copied).toContain('Summary with **bold** text.');
  });

  it('disables Markdown export buttons when article has no title and no body or summary', async () => {
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({
          title: '   ',
          content: null,
          summary: null,
        }) as never,
      },
    });
    flushSync();
    await tick();

    const copyBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-copy-markdown]',
    );
    const downloadBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-download-markdown]',
    );
    expect(copyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(downloadBtn?.getAttribute('aria-disabled')).toBe('true');
  });

  it('downloads a UTF-8 .md file with sanitized slug filename and works offline', async () => {
    let capturedBlob: Blob | null = null;
    const createObjectURL = vi.fn((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        capturedBlob = obj;
      }
      return 'blob:markdown-test-url';
    });
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURL);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);

    let downloadedName = '';
    let downloadedHref = '';
    const origCreateElement = domEnv.document.createElement.bind(
      domEnv.document,
    );
    vi.spyOn(domEnv.document, 'createElement').mockImplementation(((
      tagName: string,
    ) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
          downloadedName = (el as HTMLAnchorElement).download;
          downloadedHref = (el as HTMLAnchorElement).href;
        });
      }
      return el;
    }) as typeof domEnv.document.createElement);

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({}, { isOffline: true }) as never,
      },
    });
    flushSync();
    await tick();

    const downloadBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-download-markdown]',
    );
    expect(downloadBtn).not.toBeNull();
    expect(downloadBtn!.getAttribute('aria-label')).toBe('Download .md');
    expect(downloadBtn!.getAttribute('aria-disabled')).toBe('false');

    downloadBtn!.click();
    await tick();

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:markdown-test-url');
    expect(downloadedHref).toBe('blob:markdown-test-url');
    expect(downloadedName).toBe('markdown-export-deep-dive.md');
    expect(capturedBlob).not.toBeNull();
    expect(capturedBlob!.type).toBe('text/markdown;charset=utf-8');
    const text = await capturedBlob!.text();
    expect(text).toContain('# Markdown Export: Deep Dive');
    expect(text).toContain('```ts\nconst ok = true;\n```');
  });

  it('includes saved highlights and notes in document order when copying Markdown', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      clipboard: { writeText },
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData(
          {
            content:
              '<p>Alpha opening sentence.</p><p>Omega closing sentence.</p>',
          },
          {
            highlights: [
              {
                id: 'hl-2',
                articleId: 'art-md-1',
                quoteText: 'Omega closing sentence.',
                prefixText: '',
                suffixText: '',
                note: 'Ending takeaway',
                bodyOrigin: 'feed',
                createdAt: 1000,
                updatedAt: 1000,
              },
              {
                id: 'hl-1',
                articleId: 'art-md-1',
                quoteText: 'Alpha opening sentence.',
                prefixText: '',
                suffixText: '',
                note: 'Opening takeaway',
                bodyOrigin: 'feed',
                createdAt: 2000,
                updatedAt: 2000,
              },
            ],
          },
        ) as never,
      },
    });
    flushSync();
    await tick();

    const copyBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-copy-markdown]',
    );
    expect(copyBtn).not.toBeNull();
    copyBtn!.click();
    await tick();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String((writeText.mock.calls[0] as unknown[])[0]);
    expect(copied).toContain('## Highlights');
    expect(copied).toContain('> Alpha opening sentence.');
    expect(copied).toContain('Note: Opening takeaway');
    expect(copied).toContain('> Omega closing sentence.');
    expect(copied).toContain('Note: Ending takeaway');
    // Document order: Alpha appears before Omega despite later createdAt
    expect(copied.indexOf('> Alpha opening sentence.')).toBeLessThan(
      copied.indexOf('> Omega closing sentence.'),
    );
  });
});
