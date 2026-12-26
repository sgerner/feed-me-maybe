import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionExpired,
  isSessionExpired,
} from '#lib/client/session-auth.ts';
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
    clearSessionExpired();
  });

  afterEach(() => {
    clearSessionExpired();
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

  it('renders highlight cards, preserves filters in export and ?from= article links, and supports inline note editing and deletion', async () => {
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

    // Source article link includes encoded ?from= return path and export href preserves filters
    const articleLink = dom.container.querySelector<HTMLAnchorElement>(
      '[data-highlight-article-link]',
    );
    expect(articleLink?.getAttribute('href')).toBe(
      '/articles/art-1?from=%2Fhighlights%3Fq%3Dpassage%26feedId%3Dfeed-1%26tag%3DReading',
    );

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
        expect.objectContaining({
          method: 'PATCH',
          signal: expect.any(AbortSignal),
        }),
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
        expect.objectContaining({
          method: 'DELETE',
          signal: expect.any(AbortSignal),
        }),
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

  it('appends ?from=%2Fhighlights to article links when no filters are active', async () => {
    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 1,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 1 }],
          tags: [],
        },
      },
    });
    flushSync();

    const articleLink = dom.container.querySelector<HTMLAnchorElement>(
      '[data-highlight-article-link]',
    );
    expect(articleLink?.getAttribute('href')).toBe(
      '/articles/art-1?from=%2Fhighlights',
    );

    await unmount(mounted);
  });

  it('marks session expired on HTTP 401 responses in saveNote, deleteHighlight, and loadMore', async () => {
    let return401 = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (return401) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init?.method === 'PATCH' && url.includes('/highlights/hl-1')) {
        return new Response(
          JSON.stringify({
            highlight: { ...makeHighlight(), note: 'Recovered note' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 2,
          hasMore: true,
          nextCursor: 'cursor-2',
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 2 }],
          tags: [],
        },
      },
    });
    flushSync();

    // 401 on loadMore
    dom.container
      .querySelector<HTMLButtonElement>('[data-load-more-highlights]')
      ?.click();
    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(true);
    });

    // 401 on deleteHighlight
    clearSessionExpired();
    dom.container
      .querySelector<HTMLButtonElement>('[data-delete-highlight]')
      ?.click();
    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(true);
    });

    // 401 on saveNote
    clearSessionExpired();
    dom.container.querySelector<HTMLButtonElement>('[data-edit-note]')?.click();
    flushSync();
    dom.container.querySelector<HTMLButtonElement>('[data-save-note]')?.click();
    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(true);
    });

    // Subsequent successful request clears session expired state
    return401 = false;
    dom.container.querySelector<HTMLButtonElement>('[data-save-note]')?.click();
    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(false);
    });

    await unmount(mounted);
  });

  it('passes timeout signals and resets pending states cleanly on TimeoutError/AbortError', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_input, init) => {
        const err = new Error('The operation timed out');
        err.name = init?.method === 'DELETE' ? 'AbortError' : 'TimeoutError';
        throw err;
      });

    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 2,
          hasMore: true,
          nextCursor: 'cursor-2',
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 2 }],
          tags: [],
        },
      },
    });
    flushSync();

    // Timeout on loadMore
    const loadMoreBtn = dom.container.querySelector<HTMLButtonElement>(
      '[data-load-more-highlights]',
    )!;
    loadMoreBtn.click();
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/highlights?cursor=cursor-2',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      flushSync();
      expect(loadMoreBtn.disabled).toBe(false);
      expect(loadMoreBtn.textContent?.trim()).toBe('Load more highlights');
    });

    // Timeout on saveNote
    dom.container.querySelector<HTMLButtonElement>('[data-edit-note]')?.click();
    flushSync();
    const saveBtn =
      dom.container.querySelector<HTMLButtonElement>('[data-save-note]')!;
    saveBtn.click();
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/articles/art-1/highlights/hl-1',
        expect.objectContaining({
          method: 'PATCH',
          signal: expect.any(AbortSignal),
        }),
      );
      flushSync();
      expect(saveBtn.disabled).toBe(false);
      expect(saveBtn.textContent?.trim()).toBe('Save note');
    });

    // AbortError on deleteHighlight
    const deleteBtn = dom.container.querySelector<HTMLButtonElement>(
      '[data-delete-highlight]',
    )!;
    deleteBtn.click();
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/articles/art-1/highlights/hl-1',
        expect.objectContaining({
          method: 'DELETE',
          signal: expect.any(AbortSignal),
        }),
      );
      flushSync();
      expect(deleteBtn.disabled).toBe(false);
      expect(deleteBtn.textContent?.trim()).toBe('Delete');
    });

    await unmount(mounted);
  });

  it('shows an offline notice and disables mutations, filters, pagination, and export while offline', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 2,
          hasMore: true,
          nextCursor: 'cursor-2',
          filters: { q: 'passage', feedId: 'feed-1', tag: 'Reading' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 2 }],
          tags: [{ tag: 'Reading', normalizedTag: 'reading', count: 2 }],
        },
      },
    });
    flushSync();

    expect(
      dom.container.querySelector('[data-highlights-offline-notice]'),
    ).toBeNull();
    expect(dom.container.querySelector('[data-export-markdown]')?.tagName).toBe(
      'A',
    );

    // Transition offline via window event
    window.dispatchEvent(new Event('offline'));
    flushSync();

    expect(
      dom.container.querySelector('[data-highlights-offline-notice]'),
    ).not.toBeNull();
    const exportEl = dom.container.querySelector('[data-export-markdown]');
    expect(exportEl?.tagName).toBe('SPAN');
    expect(exportEl?.getAttribute('aria-disabled')).toBe('true');

    expect(
      dom.container.querySelector<HTMLInputElement>(
        '#highlights-keyword-filter',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLSelectElement>('#highlights-feed-filter')
        ?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLSelectElement>('#highlights-tag-filter')
        ?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-highlights-filter-submit]',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-highlights-clear-filters]',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-highlight-tag-chip]',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>('[data-edit-note]')
        ?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>('[data-delete-highlight]')
        ?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-load-more-highlights]',
      )?.disabled,
    ).toBe(true);

    // Submitting filter form while offline is guarded
    dom.container
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(navMock.goto).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Transition back online
    window.dispatchEvent(new Event('online'));
    flushSync();

    expect(
      dom.container.querySelector('[data-highlights-offline-notice]'),
    ).toBeNull();
    expect(dom.container.querySelector('[data-export-markdown]')?.tagName).toBe(
      'A',
    );
    expect(
      dom.container.querySelector<HTMLButtonElement>('[data-edit-note]')
        ?.disabled,
    ).toBe(false);

    await unmount(mounted);

    // Also respects data.offlineFallback from offline service worker envelope
    const fallbackMounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [],
          total: 0,
          hasMore: false,
          nextCursor: null,
          filters: { q: 'focus', feedId: '', tag: '' },
          feeds: [],
          tags: [],
          offlineFallback: true,
        },
      },
    });
    flushSync();

    expect(
      dom.container.querySelector('[data-highlights-offline-notice]'),
    ).not.toBeNull();
    expect(
      dom.container.querySelector<HTMLButtonElement>('[data-reset-filters]')
        ?.disabled,
    ).toBe(true);

    await unmount(fallbackMounted);
  });

  it('hands off keyboard focus on edit, cancel, save, and delete (next card, reset filters, and empty state)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH' && url.includes('/highlights/hl-1')) {
        return new Response(
          JSON.stringify({
            highlight: { ...makeHighlight({ id: 'hl-1' }), note: 'Saved note' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify({ deleted: true }), {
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
          highlights: [
            makeHighlight({ id: 'hl-1', articleId: 'art-1' }),
            makeHighlight({ id: 'hl-2', articleId: 'art-2' }),
          ],
          total: 2,
          hasMore: false,
          nextCursor: null,
          filters: { q: 'passage', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 2 }],
          tags: [],
        },
      },
    });
    flushSync();

    // startEditing focuses the note textarea
    const firstCard = dom.container.querySelector(
      '[data-highlight-card="hl-1"]',
    )!;
    firstCard.querySelector<HTMLButtonElement>('[data-edit-note]')?.click();
    await vi.waitFor(() => {
      const textarea = firstCard.querySelector('[data-highlight-note-input]');
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);
    });

    // cancelEditing returns focus to the card's edit button
    firstCard.querySelector<HTMLButtonElement>('[data-cancel-note]')?.click();
    await vi.waitFor(() => {
      const editBtn = firstCard.querySelector('[data-edit-note]');
      expect(editBtn).not.toBeNull();
      expect(document.activeElement).toBe(editBtn);
    });

    // saveNote returns focus to the card's edit button
    firstCard.querySelector<HTMLButtonElement>('[data-edit-note]')?.click();
    await vi.waitFor(() => {
      expect(firstCard.querySelector('[data-save-note]')).not.toBeNull();
    });
    firstCard.querySelector<HTMLButtonElement>('[data-save-note]')?.click();
    await vi.waitFor(() => {
      const editBtn = firstCard.querySelector('[data-edit-note]');
      expect(editBtn).not.toBeNull();
      expect(document.activeElement).toBe(editBtn);
    });

    // deleteHighlight moves focus to the next remaining card
    firstCard
      .querySelector<HTMLButtonElement>('[data-delete-highlight]')
      ?.click();
    await vi.waitFor(() => {
      const secondCardLink = dom.container.querySelector(
        '[data-highlight-card="hl-2"] [data-highlight-article-link]',
      );
      expect(secondCardLink).not.toBeNull();
      expect(document.activeElement).toBe(secondCardLink);
    });

    // Deleting the last card with active filters moves focus to Reset filters button
    dom.container
      .querySelector<HTMLButtonElement>(
        '[data-highlight-card="hl-2"] [data-delete-highlight]',
      )
      ?.click();
    await vi.waitFor(() => {
      const resetBtn = dom.container.querySelector('[data-reset-filters]');
      expect(resetBtn).not.toBeNull();
      expect(document.activeElement).toBe(resetBtn);
    });

    await unmount(mounted);

    // Deleting the last card without active filters moves focus to empty state container
    const noFilterMounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight({ id: 'hl-only', articleId: 'art-1' })],
          total: 1,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 1 }],
          tags: [],
        },
      },
    });
    flushSync();

    dom.container
      .querySelector<HTMLButtonElement>('[data-delete-highlight]')
      ?.click();
    await vi.waitFor(() => {
      const emptySection = dom.container.querySelector(
        '[data-highlights-empty]',
      );
      expect(emptySection).not.toBeNull();
      expect(document.activeElement).toBe(emptySection);
    });

    await unmount(noFilterMounted);
  });

  it('switches to Daily Review, steps through up to five cards one at a time, edits notes inline, and shows completion state', async () => {
    const batch = Array.from({ length: 5 }, (_, idx) => ({
      ...makeHighlight({
        id: `rev-${idx + 1}`,
        articleId: `art-${idx + 1}`,
        quoteText: `Review quote ${idx + 1}`,
        note: idx === 0 ? 'Old review note' : '',
        articleTitle: `Article ${idx + 1}`,
        feedTitle: `Feed ${idx + 1}`,
        articleTags: idx === 0 ? ['Retention'] : [],
      }),
      reviewCount: 0,
      reviewIntervalDays: 1,
      lastReviewedAt: null,
      nextReviewAt: Date.UTC(2026, 4, 10 + idx),
      reviewMuted: false,
    }));

    const actionsRecorded: Array<{ id: string; action: string }> = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/highlights/review')) {
          return new Response(
            JSON.stringify({
              highlights: batch,
              dueTotal: 5,
              reviewedToday: 0,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (init?.method === 'PATCH' && url.includes('/highlights/rev-1')) {
          return new Response(
            JSON.stringify({
              highlight: {
                ...batch[0],
                note: 'Updated during review',
                updatedAt: Date.UTC(2026, 4, 12),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (init?.method === 'POST' && url.includes('/review')) {
          const id =
            url.split('/api/highlights/')[1]?.split('/review')[0] ?? '';
          const parsed = JSON.parse(String(init.body)) as { action: string };
          actionsRecorded.push({ id, action: parsed.action });
          return new Response(
            JSON.stringify({
              highlight: {
                ...batch[0],
                id,
                reviewCount: parsed.action === 'mute' ? 0 : 1,
                reviewIntervalDays: parsed.action === 'keep' ? 2 : 1,
                lastReviewedAt: Date.UTC(2026, 4, 15),
                nextReviewAt:
                  parsed.action === 'mute' ? null : Date.UTC(2026, 4, 17),
                reviewMuted: parsed.action === 'mute',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      });

    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 5,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 5 }],
          tags: [{ tag: 'Retention', normalizedTag: 'retention', count: 1 }],
          dueReviewCount: 5,
          reviewedToday: 0,
        },
      },
    });
    flushSync();

    // Badge shows initial due count
    expect(
      dom.container
        .querySelector('[data-daily-review-badge]')
        ?.textContent?.trim(),
    ).toBe('5');

    // Switch to Daily Review mode
    dom.container
      .querySelector<HTMLButtonElement>('[data-highlights-mode="review"]')
      ?.click();

    await vi.waitFor(() => {
      flushSync();
      expect(
        dom.container
          .querySelector('[data-review-progress]')
          ?.textContent?.trim(),
      ).toBe('1 of 5');
      expect(
        dom.container
          .querySelector('[data-highlight-quote]')
          ?.textContent?.trim(),
      ).toBe('Review quote 1');
    });

    // Only one review card rendered at a time
    expect(dom.container.querySelectorAll('[data-review-card]')).toHaveLength(
      1,
    );

    // Inline note editing works inside Daily Review
    dom.container.querySelector<HTMLButtonElement>('[data-edit-note]')?.click();
    flushSync();
    const textarea = dom.container.querySelector<HTMLTextAreaElement>(
      '[data-highlight-note-input]',
    )!;
    textarea.value = 'Updated during review';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    dom.container.querySelector<HTMLButtonElement>('[data-save-note]')?.click();

    await vi.waitFor(() => {
      flushSync();
      expect(
        dom.container
          .querySelector('[data-highlight-note]')
          ?.textContent?.trim(),
      ).toBe('Updated during review');
    });

    // Step through all 5 cards using keep, sooner, mute, keep, keep
    const plan: Array<'keep' | 'sooner' | 'mute'> = [
      'keep',
      'sooner',
      'mute',
      'keep',
      'keep',
    ];
    for (let i = 0; i < plan.length; i++) {
      const action = plan[i]!;
      dom.container
        .querySelector<HTMLButtonElement>(`[data-review-action="${action}"]`)
        ?.click();
      if (i < plan.length - 1) {
        await vi.waitFor(() => {
          flushSync();
          expect(
            dom.container
              .querySelector('[data-review-progress]')
              ?.textContent?.trim(),
          ).toBe(`${i + 2} of 5`);
          expect(
            dom.container
              .querySelector('[data-highlight-quote]')
              ?.textContent?.trim(),
          ).toBe(`Review quote ${i + 2}`);
        });
      }
    }

    await vi.waitFor(() => {
      flushSync();
      expect(
        dom.container.querySelector('[data-review-complete]'),
      ).not.toBeNull();
      expect(dom.container.textContent).toContain('Daily review complete');
    });

    expect(actionsRecorded).toEqual([
      { id: 'rev-1', action: 'keep' },
      { id: 'rev-2', action: 'sooner' },
      { id: 'rev-3', action: 'mute' },
      { id: 'rev-4', action: 'keep' },
      { id: 'rev-5', action: 'keep' },
    ]);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/highlights\/review\?limit=5&since=\d+$/),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await unmount(mounted);
  });

  it('renders empty state when no highlights are due and disables review actions when offline', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ highlights: [], dueTotal: 0, reviewedToday: 0 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight()],
          total: 1,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 1 }],
          tags: [],
          dueReviewCount: 0,
          reviewedToday: 0,
        },
      },
    });
    flushSync();

    dom.container
      .querySelector<HTMLButtonElement>('[data-highlights-mode="review"]')
      ?.click();

    await vi.waitFor(() => {
      flushSync();
      expect(dom.container.querySelector('[data-review-empty]')).not.toBeNull();
      expect(dom.container.textContent).toContain(
        'No highlights due for review',
      );
    });

    await unmount(mounted);

    // Offline disables Keep/Sooner/Mute on an active review card
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          highlights: [
            {
              ...makeHighlight({ id: 'rev-off' }),
              reviewCount: 0,
              reviewIntervalDays: 1,
              lastReviewedAt: null,
              nextReviewAt: Date.UTC(2026, 4, 10),
              reviewMuted: false,
            },
          ],
          dueTotal: 1,
          reviewedToday: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const offlineMounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [makeHighlight({ id: 'rev-off' })],
          total: 1,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [{ id: 'feed-1', title: 'Focus Journal', count: 1 }],
          tags: [],
          dueReviewCount: 1,
          reviewedToday: 0,
        },
      },
    });
    flushSync();

    dom.container
      .querySelector<HTMLButtonElement>('[data-highlights-mode="review"]')
      ?.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dom.container.querySelector('[data-review-card]')).not.toBeNull();
    });

    window.dispatchEvent(new Event('offline'));
    flushSync();

    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-review-action="keep"]',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-review-action="sooner"]',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>(
        '[data-review-action="mute"]',
      )?.disabled,
    ).toBe(true);
    expect(
      dom.container.querySelector<HTMLButtonElement>('[data-edit-note]')
        ?.disabled,
    ).toBe(true);

    await unmount(offlineMounted);
  });

  it('loads after reconnecting, skips a card reviewed elsewhere, and can resume a muted highlight', async () => {
    const muted = { ...makeHighlight({ id: 'muted-1' }), reviewMuted: true };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (init?.method !== 'POST') {
        return Response.json({
          highlights: [makeHighlight({ id: 'stale-1' })],
          dueTotal: 1,
          reviewedToday: 0,
        });
      }
      if (String(input).includes('stale-1')) {
        return Response.json({ error: 'not due' }, { status: 409 });
      }
      return Response.json({
        highlight: { ...muted, reviewMuted: false, nextReviewAt: 1 },
      });
    });
    const mounted = mount(HighlightsPage, {
      target: dom.container,
      props: {
        data: {
          highlights: [muted],
          total: 1,
          hasMore: false,
          nextCursor: null,
          filters: { q: '', feedId: '', tag: '' },
          feeds: [],
          tags: [],
        },
      },
    });
    flushSync();
    const click = (selector: string) => {
      dom.container.querySelector<HTMLButtonElement>(selector)!.click();
      flushSync();
    };
    const waitForElement = (selector: string) =>
      vi.waitFor(() => {
        flushSync();
        expect(dom.container.querySelector(selector)).not.toBeNull();
      });

    window.dispatchEvent(new Event('offline'));
    flushSync();
    click('[data-highlights-mode="review"]');
    window.dispatchEvent(new Event('online'));
    await waitForElement('[data-review-card]');

    click('[data-review-action="keep"]');
    await waitForElement('[data-review-complete]');

    click('[data-highlights-mode="all"]');
    click('[data-resume-review]');
    await vi.waitFor(() => {
      flushSync();
      expect(dom.container.querySelector('[data-resume-review]')).toBeNull();
    });

    await unmount(mounted);
  });
});
