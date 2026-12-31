import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpmlPreviewResult } from '#lib/feeds.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import OpmlImportPreviewModal from './OpmlImportPreviewModal.svelte';

describe('OpmlImportPreviewModal', () => {
  let env: DomTestEnv;

  beforeEach(() => {
    env = setupDomTestEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it('renders custom generic title, truncation banner, invalid heading, and confirms only checked feeds', async () => {
    const preview: OpmlPreviewResult = {
      new: [
        {
          status: 'new',
          url: 'https://alpha.example/feed.xml',
          displayUrl: 'https://alpha.example/feed.xml',
          title: 'Alpha Blog',
          category: '',
          duplicateCount: 1,
        },
        {
          status: 'new',
          url: 'https://beta.example/feed.xml',
          displayUrl: 'https://beta.example/feed.xml',
          title: 'Beta Blog',
          category: '',
          duplicateCount: 0,
        },
      ],
      existing: [],
      invalid: [
        {
          status: 'invalid',
          displayUrl: 'http://127.0.0.1/private.xml',
          title: '',
          category: '',
          reason: 'Private network URLs are not allowed',
        },
      ],
      summary: {
        total: 3,
        newCount: 2,
        existingCount: 0,
        invalidCount: 1,
        duplicateCount: 1,
        truncatedCount: 4,
      },
      truncatedCount: 4,
    };

    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    const instance = mount(OpmlImportPreviewModal, {
      target: env.container,
      props: {
        open: true,
        preview,
        sourceLabel: 'urls.txt',
        title: 'Preview Feed List',
        invalidHeading: 'Invalid or unreachable URLs',
        duplicateBadgeLabel: 'Duplicate URL',
        onConfirm,
        onCancel,
      },
    });
    flushSync();

    try {
      const text = (env.container.textContent ?? '').replace(/\s+/g, ' ');
      expect(text).toContain('Preview Feed List');
      expect(text).toContain('4 extra URLs skipped');
      expect(text).toContain(
        'Previewed the first 25 unique URLs. 4 additional URLs were skipped.',
      );
      expect(text).toContain('Invalid or unreachable URLs (1)');
      expect(text).toContain('Duplicate URL (+1)');

      // Uncheck the second feed so only Alpha Blog is confirmed
      const checkboxes = Array.from(
        env.container.querySelectorAll('input[type="checkbox"]'),
      ) as HTMLInputElement[];
      expect(checkboxes).toHaveLength(3);
      checkboxes[1].checked = false;
      checkboxes[1].dispatchEvent(
        new env.window.Event('change', { bubbles: true }),
      );
      flushSync();

      const confirmButton = Array.from(
        env.container.querySelectorAll('button'),
      ).find((button) => button.textContent?.includes('Import 1 feed'));
      expect(confirmButton).toBeTruthy();
      confirmButton!.dispatchEvent(
        new env.window.MouseEvent('click', { bubbles: true }),
      );
      flushSync();

      expect(onConfirm).toHaveBeenCalledWith([
        'https://alpha.example/feed.xml',
      ]);
    } finally {
      await unmount(instance);
    }
  });

  it('renders custom empty-state text when no feeds were discovered', async () => {
    const emptyPreview: OpmlPreviewResult = {
      new: [],
      existing: [],
      invalid: [],
      summary: {
        total: 0,
        newCount: 0,
        existingCount: 0,
        invalidCount: 0,
        duplicateCount: 0,
      },
    };

    const instance = mount(OpmlImportPreviewModal, {
      target: env.container,
      props: {
        open: true,
        preview: emptyPreview,
        title: 'Preview Blogroll Feeds',
        emptyMessage: 'No public outbound feed links were found on this page.',
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      },
    });
    flushSync();

    try {
      const text = env.container.textContent ?? '';
      expect(text).toContain('Preview Blogroll Feeds');
      expect(text).toContain(
        'No public outbound feed links were found on this page.',
      );
    } finally {
      await unmount(instance);
    }
  });
});
