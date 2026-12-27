import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import FeedToolbar from './FeedToolbar.svelte';
import StreamHeader from './StreamHeader.svelte';

describe('StreamHeader', () => {
  it('renders sr-only h1 with no outer header wrapper when srOnly is true', () => {
    const { body } = render(StreamHeader, {
      props: { title: 'All Articles', srOnly: true },
    });

    expect(body).toContain('<h1 class="sr-only">All Articles</h1>');
    expect(body).not.toContain('<header');
  });

  it('stacks header content below lg and renders eyebrow, title, subtitle, badges, and actions', () => {
    const badges = createRawSnippet(() => ({
      render: () => '<span data-badge="proxy">Proxy</span>',
    }));
    const actions = createRawSnippet(() => ({
      render: () => '<button type="button" class="h-10">Refresh feed</button>',
    }));

    const { body } = render(StreamHeader, {
      props: {
        eyebrow: 'Unread',
        title: 'Distributed Systems Weekly Digest',
        subtitle: '12 unread stories.',
        badges,
        actions,
      },
      context: new Map([['openQuickJump', () => undefined]]),
    });

    expect(body).toContain('flex-col');
    expect(body).toContain('lg:flex-row');
    expect(body).toContain('lg:items-start');
    expect(body).toContain('lg:justify-between');
    expect(body).not.toContain('md:flex-row');
    expect(body).toContain(
      '<p class="eyebrow text-[var(--fmm-accent)]">Unread</p>',
    );
    expect(body).toContain(
      '<h1 class="section-title break-words">Distributed Systems Weekly Digest</h1>',
    );
    expect(body).toContain(
      '<p class="section-subtitle max-w-2xl">12 unread stories.</p>',
    );
    expect(body).toContain('data-badge="proxy"');
    expect(body).toContain('Refresh feed');
    expect(body).toContain('data-quick-jump-trigger');
    expect(body).toContain('title="Quick jump (⌘K)"');
    expect(body).toContain('<span>Jump</span>');
  });

  it('omits mobile Quick jump button when showQuickJump is false', () => {
    const { body } = render(StreamHeader, {
      props: {
        title: 'Inbox',
        showQuickJump: false,
      },
      context: new Map([['openQuickJump', () => undefined]]),
    });

    expect(body).not.toContain('data-quick-jump-trigger');
  });
});

describe('FeedToolbar', () => {
  it('renders mb-3 md:mb-5 spacing without border-b wrapper and supports actions and secondary filter row without a Jump button', () => {
    const children = createRawSnippet(() => ({
      render: () =>
        '<div class="feed-sort-tabs" role="group" aria-label="Sort search results"><button type="button" class="feed-sort-tab feed-sort-tab-active">Relevance</button></div>',
    }));
    const actions = createRawSnippet(() => ({
      render: () =>
        '<a href="/search?q=is%3Aunread" class="btn preset-tonal">Search unread</a>',
    }));
    const filters = createRawSnippet(() => ({
      render: () =>
        '<div id="search-filter-group" role="group" aria-label="Search filters"><button type="button">Unread</button></div>',
    }));

    const { body } = render(FeedToolbar, {
      props: { children, actions, filters },
      context: new Map([['openQuickJump', () => undefined]]),
    });

    expect(body).toContain('mb-3');
    expect(body).toContain('md:mb-5');
    expect(body).not.toContain('border-b');
    expect(body).not.toContain('-mx-3');
    expect(body).toContain('aria-label="Sort search results"');
    expect(body).toContain('Search unread');
    expect(body).not.toContain('data-quick-jump-trigger');
    expect(body).toContain('id="search-filter-group"');
    expect(body).toContain('role="group"');
    expect(body).toContain('aria-label="Stream density"');
    expect(body).toContain('data-stream-density-option="cards"');
    expect(body).toContain('data-stream-density-option="compact"');
    expect(body).toContain('aria-pressed="true"');
    expect(body).toContain('aria-pressed="false"');
    expect(body).toContain('Cards');
    expect(body).toContain('Compact');
    expect(body).toContain('data-select-mode-toggle');
    expect(body).toContain('>Select<');
  });

  it('renders an accessible Select toggle reflecting pressed state and allows hiding it', () => {
    const children = createRawSnippet(() => ({
      render: () => '<div>Filters</div>',
    }));

    const inactive = render(FeedToolbar, {
      props: { children, selectMode: false },
    }).body;
    expect(inactive).toContain('data-select-mode-toggle');
    expect(inactive).toMatch(
      /data-select-mode-toggle[^>]*aria-pressed="false"/,
    );

    const active = render(FeedToolbar, {
      props: { children, selectMode: true },
    }).body;
    expect(active).toMatch(/data-select-mode-toggle[^>]*aria-pressed="true"/);

    const hidden = render(FeedToolbar, {
      props: { children, showSelectToggle: false },
    }).body;
    expect(hidden).not.toContain('data-select-mode-toggle');
  });
});
