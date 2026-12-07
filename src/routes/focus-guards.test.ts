import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/search'),
  state: {} as Record<string, unknown>,
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    pinnedSearches: [],
  } as Record<string, unknown>,
}));

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  refreshAll: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => navMocks);

import MemoryPage from './settings/memory/+page.svelte';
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

  it('renders /settings/memory heading tabindex and archived restore controls with exact visible label prefixes', () => {
    mockPage.url = new URL('http://localhost/settings/memory');
    const doc = renderDom(MemoryPage, {
      data: {
        preferences: [
          {
            id: 'pref-1',
            polarity: 'positive',
            type: 'topic',
            label: 'topic:distributed_systems',
            displayLabel: 'Distributed Systems',
            displayType: 'Topic',
            strength: 0.85,
            evidence_count: 3,
          },
        ],
        archivedPreferences: [
          {
            id: 'arch-1',
            polarity: 'negative',
            type: 'author',
            label: 'author:jane_doe',
            displayLabel: 'Jane Doe',
            displayType: 'Author',
            strength: 0.7,
            evidence_count: 2,
            archive_reason: 'user_deleted',
          },
          {
            id: 'arch-2',
            polarity: 'positive',
            type: 'topic',
            label: 'topic:sqlite',
            displayLabel: 'SQLite',
            displayType: 'Topic',
            strength: 0.9,
            evidence_count: 4,
            archive_reason: 'reset_training',
          },
        ],
      },
    });

    const heading = doc.getElementById('memory-preferences-heading');
    expect(heading?.getAttribute('tabindex')).toBe('-1');

    const restoreAllBtn = doc.getElementById('restore-all-archived-prefs');
    expect(restoreAllBtn?.textContent?.trim()).toBe('Restore all (2)');

    const restoreFirst = doc.getElementById('restore-pref-arch-1');
    expect(restoreFirst).not.toBeNull();
    expect(
      hasExactVisibleLabelPrefix(
        restoreFirst?.getAttribute('aria-label') ?? '',
        restoreFirst?.textContent?.trim() ?? '',
      ),
    ).toBe(true);
  });

  it('renders grouped mixed-polarity and Balanced archive cards with net strength, opposing counts, and accessible Restore labels on /settings/memory', () => {
    mockPage.url = new URL('http://localhost/settings/memory');
    const doc = renderDom(MemoryPage, {
      data: {
        preferences: [],
        archivedPreferences: [
          {
            id: 'arch-obit',
            polarity: 'positive',
            type: 'negative_filter',
            label: 'negative_filter:obituary',
            displayLabel: 'Obituary',
            displayType: 'Content Filter (Allowed)',
            strength: 0.25,
            evidence_count: 5,
            opposing_evidence_count: 3,
            explanation: 'Boosted tributes while downvoting routine notices.',
            archive_reason: 'user_deleted',
          },
          {
            id: 'arch-crypto',
            polarity: 'neutral',
            type: 'topic',
            label: 'topic:crypto',
            displayLabel: 'Crypto',
            displayType: 'Topic',
            strength: 0,
            evidence_count: 2,
            opposing_evidence_count: 2,
            archive_reason: 'reset_training',
          },
          {
            id: 'arch-clickbait',
            polarity: 'negative',
            type: 'signal',
            label: 'signal:clickbait',
            displayLabel: 'Clickbait',
            displayType: 'Quality Signal',
            strength: 0.4,
            evidence_count: 4,
            opposing_evidence_count: 1,
            archive_reason: 'user_deleted',
          },
        ],
      },
    });

    const archivedSection = doc.querySelector(
      'section[aria-labelledby="archived-preferences-heading"]',
    );
    expect(archivedSection).not.toBeNull();
    const text = (archivedSection?.textContent ?? '').replace(/\s+/g, ' ');

    expect(text).toContain('Archived Preferences (3)');
    expect(text).toContain('Restore all (3)');
    expect(text).toContain('Preferred');
    expect(text).toContain('Content Filter (Allowed)');
    expect(text).toContain('25% net strength · 5 positive · 3 negative');
    expect(text).toContain('Balanced');
    expect(text).toContain('0% net strength · 2 positive · 2 negative');
    expect(text).toContain('Avoided');
    expect(text).toContain('40% net strength · 4 negative · 1 positive');

    for (const [id, label] of [
      ['arch-obit', 'Obituary'],
      ['arch-crypto', 'Crypto'],
      ['arch-clickbait', 'Clickbait'],
    ] as const) {
      const btn = doc.getElementById(`restore-pref-${id}`);
      expect(btn).not.toBeNull();
      expect(btn?.getAttribute('aria-label')).toBe(
        `Restore preference "${label}"`,
      );
      expect(
        hasExactVisibleLabelPrefix(
          btn?.getAttribute('aria-label') ?? '',
          btn?.textContent?.trim() ?? '',
        ),
      ).toBe(true);
    }
  });
});
