import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/search'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    pinnedSearches: [],
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  refreshAll: vi.fn(),
}));

import RecoveryPage from './recovery/+page.svelte';
import SearchPage from './search/+page.svelte';

function renderDom(component: any, props: Record<string, unknown> = {}) {
  const { body } = render(component, { props });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  return document;
}

describe('Search and Recovery initial disclosure and ARIA contracts', () => {
  beforeEach(() => {
    mockPage.url = new URL('http://localhost/search');
    mockPage.data = {
      userId: 'admin',
      sessionId: 'test-session',
      pinnedSearches: [
        {
          id: 'ss-a11y',
          name: 'Accessibility',
          query: 'accessibility',
          sort: 'relevance',
          pinned: true,
          unreadCount: 1,
          totalCount: 4,
        },
      ],
    };
  });

  it('wires #save-search-form hidden by default alongside #saved-search-edit-{id} triggers on /search', () => {
    const doc = renderDom(SearchPage);
    const details = doc.querySelector('details[aria-label="Saved searches"]');
    expect(details).not.toBeNull();
    expect(details?.hasAttribute('open')).toBe(true);

    const saveForm = doc.getElementById('save-search-form');
    expect(saveForm).not.toBeNull();
    expect(saveForm?.hasAttribute('hidden')).toBe(true);

    const nameInput = doc.getElementById('saved-search-name');
    expect(nameInput).not.toBeNull();

    const editBtn = doc.getElementById('saved-search-edit-ss-a11y');
    expect(editBtn).not.toBeNull();
    expect(editBtn?.getAttribute('aria-label')).toBe(
      'Edit saved search Accessibility',
    );
  });

  it('renders /recovery heading with programmatic focus tabindex and search fallback input', () => {
    mockPage.url = new URL('http://localhost/recovery');
    const doc = renderDom(RecoveryPage);

    const heading = doc.querySelector('h1.section-title');
    expect(heading?.textContent?.trim()).toBe('Recovery');
    expect(heading?.getAttribute('tabindex')).toBe('-1');

    const searchInput = doc.getElementById('recovery-search');
    expect(searchInput).not.toBeNull();

    expect(
      hasExactVisibleLabelPrefix('Restore Hidden Article', 'Restore'),
    ).toBe(true);
    expect(
      hasExactVisibleLabelPrefix('Restoring… Hidden Article', 'Restoring…'),
    ).toBe(true);
  });
});
