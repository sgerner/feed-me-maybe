import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import type { HighlightWithArticle } from '#lib/utils/article-highlights.ts';

const navMock = vi.hoisted(() => ({
  goto: vi.fn<(url: string, opts?: unknown) => Promise<void>>(() =>
    Promise.resolve(),
  ),
}));

vi.mock('$app/navigation', () => ({
  goto: navMock.goto,
}));

import HighlightsPage from './+page.svelte';

function makeHighlight(
  overrides: Partial<HighlightWithArticle> = {},
): HighlightWithArticle {
  return {
    id: 'hl-1',
    articleId: 'art-1',
    quoteText: 'Important passage to remember.',
    prefixText: '',
    suffixText: '',
    note: 'Initial note',
    bodyOrigin: 'feed',
    createdAt: Date.UTC(2026, 4, 10),
    updatedAt: Date.UTC(2026, 4, 10),
    articleTitle: 'Deep Work in Practice',
    articleUrl: 'https://example.com/deep-work',
    articlePublishedAt: Date.UTC(2026, 4, 9),
    feedId: 'feed-1',
    feedTitle: 'Focus Journal',
    articleTags: ['Reading'],
    ...overrides,
  };
}

describe('/highlights page', () => {
  let dom: DomTestEnv;

  beforeEach(() => {
    dom = setupDomTestEnv();
    navMock.goto.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    dom.cleanup();
  });

  it('renders an empty state and disables Markdown export when no highlights exist', async () => {
    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [],
          total: 0,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [],
          tags: [],
        },
      },
    });
    flushSync();

    expect(
      dom.container.querySelector('[data-highlights-empty]'),
    ).not.toBeNull();
    expect(dom.container.textContent).toContain('No highlights yet');
    const exportEl = dom.container.querySelector('[data-export-markdown]');
    expect(exportEl?.getAttribute('aria-disabled')).toBe('true');

    await unmount(mounted);
  });

  it('renders highlight cards, preserves filters in export link, and supports inline note editing and deletion', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'PATCH' && url.includes('/highlights/hl-1')) {
          return new Response(
            JSON.stringify({
              highlight: {
                ...makeHighlight(),
                note: 'Updated note text',
                updatedAt: Date.UTC(2026, 4, 11),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (init?.method === 'DELETE' && url.includes('/highlights/hl-1')) {
          return new Response(JSON.stringify({ deleted: true, id: 'hl-1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 1,
          hasMore: false,
          nextCursor: null,
          filters: { q: 'passage', feedId: 'feed-1', tag: 'Reading' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 1 }],
          tags: [{ tag: 'Reading', normalizedTag: 'reading', count: 1 }],
        },
      },
    });
    flushSync();

    // Source article link and export href
    const articleLink = dom.container.querySelector<HTMLAnchorElement>(
      '[data-highlight-article-link]',
    );
    expect(articleLink?.getAttribute('href')).toBe('/articles/art-1');

    const exportLink = dom.container.querySelector<HTMLAnchorElement>(
      '[data-export-markdown]',
    );
    expect(exportLink?.getAttribute('href')).toBe(
      '/api/highlights?format=markdown&q=passage&feedId=feed-1&tag=Reading',
    );

    // Inline note edit
    const editBtn =
      dom.container.querySelector<HTMLButtonElement>('[data-edit-note]');
    editBtn?.click();
    flushSync();

    const textarea = dom.container.querySelector<HTMLTextAreaElement>(
      '[data-highlight-note-input]',
    );
    expect(textarea).not.toBeNull();
    textarea!.value = 'Updated note text';
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const saveBtn =
      dom.container.querySelector<HTMLButtonElement>('[data-save-note]');
    saveBtn?.click();

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/articles/art-1/highlights/hl-1',
        expect.objectContaining({ method: 'PATCH' }),
      );
      flushSync();
      expect(
        dom.container
          .querySelector('[data-highlight-note]')
          ?.textContent?.trim(),
      ).toBe('Updated note text');
    });

    // Delete highlight
    const deleteBtn = dom.container.querySelector<HTMLButtonElement>(
      '[data-delete-highlight]',
    );
    deleteBtn?.click();

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/articles/art-1/highlights/hl-1',
        expect.objectContaining({ method: 'DELETE' }),
      );
      flushSync();
      expect(
        dom.container.querySelector('[data-highlight-card="hl-1"]'),
      ).toBeNull();
      expect(
        dom.container.querySelector('[data-highlights-empty]'),
      ).not.toBeNull();
    });

    await unmount(mounted);
  });
});
