import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import FeedsPage from './+page.svelte';

const currentDir = dirname(fileURLToPath(import.meta.url));

function makeFeedsFixture() {
  const now = Date.now();
  return [
    {
      id: 'feed-healthy',
      url: 'https://healthy.example.com/rss.xml',
      title: 'Healthy Engineering Weekly',
      category: 'Distributed Systems & Infrastructure Architecture',
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: 'success',
      last_fetch_at: now - 5 * 60_000,
      last_error: null,
      poll_interval_mins: 15,
      health_status: 'healthy',
      health_stale: false,
      unread_count: 12,
      saved_count: 4,
      visible_count: 28,
      article_count: 30,
    },
    {
      id: 'feed-never-synced',
      url: 'https://neversynced.example.com/atom.xml',
      title: 'Pending First Sync Feed',
      category: null,
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: null,
      last_fetch_at: null,
      last_error: null,
      poll_interval_mins: 15,
      health_status: 'never',
      health_stale: false,
      unread_count: 0,
      saved_count: 0,
      visible_count: 0,
      article_count: 0,
    },
    {
      id: 'feed-errored',
      url: 'https://broken.example.com/feed.xml',
      title: 'Broken Upstream Feed',
      category: 'Operations',
      icon_url: null,
      enabled: 1,
      error_count: 3,
      last_fetch_status: 'error',
      last_fetch_at: now - 45 * 60_000,
      last_error:
        'Upstream HTTP 503 Service Unavailable while fetching XML feed payload from origin server',
      poll_interval_mins: 15,
      health_status: 'error',
      health_stale: false,
      unread_count: 2,
      saved_count: 1,
      visible_count: 9,
      article_count: 9,
    },
  ];
}

describe('/feeds +page.svelte category button target sizing and spacing', () => {
  it('renders Edit category with .btn and 24x24px minimum target utilities across healthy, Never synced, and last_error cards', () => {
    const feeds = makeFeedsFixture();
    const { body } = render(FeedsPage, {
      props: {
        data: {
          feeds,
          totalUnread: 14,
        },
      },
      context: new Map([['openAddFeed', () => undefined]]),
    });

    const { document } = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    );

    expect(document.body.textContent).toContain('Healthy');
    expect(document.body.textContent).toContain('Never synced');
    expect(document.body.textContent).toContain(
      'Upstream HTTP 503 Service Unavailable',
    );

    const editButtons = Array.from(document.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Edit category',
    );
    expect(editButtons).toHaveLength(3);

    for (const button of editButtons) {
      expect(button.getAttribute('type')).toBe('button');
      const classes = new Set(
        (button.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      for (const expectedClass of [
        'btn',
        'preset-tonal',
        'inline-flex',
        'min-h-6',
        'min-w-6',
        'shrink-0',
        'items-center',
        'justify-center',
        'px-2.5',
        'py-1',
        'text-xs',
      ]) {
        expect(classes.has(expectedClass)).toBe(true);
      }
      expect(classes.has('hover:underline')).toBe(false);

      const row = button.parentElement;
      expect(row).not.toBeNull();
      const rowClasses = new Set(
        (row?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(rowClasses.has('flex')).toBe(true);
      expect(rowClasses.has('items-center')).toBe(true);
      expect(rowClasses.has('justify-between')).toBe(true);
      expect(rowClasses.has('gap-2')).toBe(true);

      const labelSpan = row?.querySelector('span');
      expect(labelSpan).not.toBeNull();
      const labelClasses = new Set(
        (labelSpan?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(labelClasses.has('min-w-0')).toBe(true);
      expect(labelClasses.has('truncate')).toBe(true);

      const wrapper = row?.parentElement;
      expect(wrapper).not.toBeNull();
      const wrapperClasses = new Set(
        (wrapper?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(wrapperClasses.has('my-3')).toBe(true);
      expect(wrapperClasses.has('mt-3')).toBe(false);

      const card = wrapper?.parentElement;
      expect(card).not.toBeNull();
      const cardClasses = new Set(
        (card?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(cardClasses.has('min-w-0')).toBe(true);

      const statsLink = wrapper?.nextElementSibling;
      expect(statsLink?.tagName.toLowerCase()).toBe('a');
      expect(statsLink?.getAttribute('href')).toMatch(/^\/feeds\/feed-/);
      const statsClasses = new Set(
        (statsLink?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(statsClasses.has('mt-auto')).toBe(true);
    }
  });

  it('keeps min-h-6 and min-w-6 on inline category Save and Cancel buttons', () => {
    const template = readFileSync(resolve(currentDir, '+page.svelte'), 'utf8');
    const saveMatch = template.match(
      /<button\s+type="submit"\s+class="([^"]+)"\s+disabled=\{savingCategory\}\s*>\s*Save\s*<\/button>/,
    );
    const cancelMatch = template.match(
      /<button\s+type="button"\s+class="([^"]+)"\s+onclick=\{cancelCategoryEdit\}\s+disabled=\{savingCategory\}\s*>\s*Cancel\s*<\/button>/,
    );

    expect(saveMatch).not.toBeNull();
    expect(cancelMatch).not.toBeNull();

    const saveClasses = new Set(saveMatch![1].split(/\s+/).filter(Boolean));
    expect(saveClasses.has('btn')).toBe(true);
    expect(saveClasses.has('min-h-6')).toBe(true);
    expect(saveClasses.has('min-w-6')).toBe(true);

    const cancelClasses = new Set(cancelMatch![1].split(/\s+/).filter(Boolean));
    expect(cancelClasses.has('btn')).toBe(true);
    expect(cancelClasses.has('min-h-6')).toBe(true);
    expect(cancelClasses.has('min-w-6')).toBe(true);
  });
});
