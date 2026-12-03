import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
});
