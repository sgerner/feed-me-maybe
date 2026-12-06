import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { parseHTML } from 'linkedom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/inbox'),
  params: {} as Record<string, string>,
  data: {} as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  invalidateAll: vi.fn(),
  refreshAll: vi.fn(),
}));

import FeedIcon from '#lib/components/FeedIcon.svelte';
import Layout from './+layout.svelte';

const sampleFeeds = [
  {
    id: 'feed-root',
    title: 'Root Dispatch',
    icon_url: 'https://root.example/favicon.ico',
    category: null,
    unread_count: 2,
  },
  {
    id: 'feed-ai',
    title: 'AI Research',
    icon_url: 'https://ai.example/favicon.ico',
    category: 'AI',
    unread_count: 5,
  },
  {
    id: 'feed-tech',
    title: 'Systems Weekly',
    icon_url: 'https://tech.example/favicon.ico',
    category: 'Tech',
    unread_count: 1,
  },
];

function renderDocument(component: any, props: Record<string, unknown> = {}) {
  const { body } = render(component, { props });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  return document;
}

describe('FeedIcon and +layout.svelte SSR sidebar icon gating', () => {
  beforeEach(() => {
    mockPage.url = new URL('http://localhost/inbox');
    mockPage.params = {};
    mockPage.data = {
      userId: 'admin',
      sessionId: 'sess-ssr',
      feeds: sampleFeeds,
      totalFeeds: sampleFeeds.length,
      pausedFeeds: 0,
      feedCategories: ['AI', 'Tech'],
      pinnedSearches: [],
    };
  });

  it('defaults loading="lazy" and decoding="async" for both card and sidebar FeedIcon variants unless lazy is false', () => {
    const cardDoc = renderDocument(FeedIcon, {
      src: 'https://card.example/icon.png',
      variant: 'card',
    });
    const cardImg = cardDoc.querySelector('img');
    expect(cardImg).not.toBeNull();
    expect(cardImg?.getAttribute('loading')).toBe('lazy');
    expect(cardImg?.getAttribute('decoding')).toBe('async');

    const sidebarDoc = renderDocument(FeedIcon, {
      src: 'https://sidebar.example/icon.png',
      variant: 'sidebar',
    });
    const sidebarWrapper = sidebarDoc.querySelector('span');
    expect(sidebarWrapper?.getAttribute('class')).toContain('h-5');
    expect(sidebarWrapper?.getAttribute('class')).toContain('w-5');
    const sidebarImg = sidebarDoc.querySelector('img');
    expect(sidebarImg).not.toBeNull();
    expect(sidebarImg?.getAttribute('loading')).toBe('lazy');
    expect(sidebarImg?.getAttribute('decoding')).toBe('async');

    const eagerDoc = renderDocument(FeedIcon, {
      src: 'https://eager.example/icon.png',
      variant: 'sidebar',
      lazy: false,
    });
    const eagerImg = eagerDoc.querySelector('img');
    expect(eagerImg).not.toBeNull();
    expect(eagerImg?.hasAttribute('loading')).toBe(false);
    expect(eagerImg?.hasAttribute('decoding')).toBe(false);
  });

  it('passes null icon sources during SSR across primary and auto-expanded routes while preserving split folder rows and feed links', () => {
    const children = createRawSnippet(() => ({
      render: () => '<main id="ssr-route-body">Stream</main>',
    }));

    const routes = [
      'http://localhost/',
      'http://localhost/inbox',
      'http://localhost/saved',
      'http://localhost/articles/art-1',
      'http://localhost/search',
      'http://localhost/digest',
      'http://localhost/feeds/feed-ai',
      'http://localhost/?category=AI',
    ];

    for (const href of routes) {
      mockPage.url = new URL(href);
      const doc = renderDocument(Layout, {
        children,
        data: {
          userId: 'admin',
          sessionId: 'sess-ssr',
          feeds: sampleFeeds,
          totalFeeds: sampleFeeds.length,
          pausedFeeds: 0,
          feedCategories: ['AI', 'Tech'],
          pinnedSearches: [],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
          },
        },
      });

      const sourcesContainer = doc.querySelector(
        '#app-sidebar [data-sidebar-sources]',
      );
      expect(sourcesContainer).not.toBeNull();
      expect(
        doc.querySelector('#app-sidebar [data-sidebar-browse-sources]'),
      ).toBeNull();

      const categoryGroups = Array.from(
        doc.querySelectorAll('#app-sidebar [data-sidebar-category]'),
      );
      expect(
        categoryGroups.map((el) => el.getAttribute('data-sidebar-category')),
      ).toEqual(['AI', 'Tech']);

      const isAutoExpanded =
        href.endsWith('/feeds/feed-ai') || href.endsWith('/?category=AI');
      const feedLinks = Array.from(
        doc.querySelectorAll('#app-sidebar a[href^="/feeds/"]'),
      );
      expect(feedLinks).toHaveLength(isAutoExpanded ? 2 : 1);

      // Zero feed icon <img> elements inside #app-sidebar during SSR; inline placeholder SVGs are rendered instead
      expect(
        doc.querySelectorAll('#app-sidebar [data-sidebar-sources] img'),
      ).toHaveLength(0);
      for (const sidebarImg of Array.from(
        doc.querySelectorAll('#app-sidebar img'),
      )) {
        expect(sidebarImg.getAttribute('loading')).toBe('lazy');
        expect(sidebarImg.getAttribute('decoding')).toBe('async');
      }
      expect(
        feedLinks.every(
          (link) =>
            link.querySelector('span.h-5.w-5 svg') !== null &&
            link.querySelector('img') === null,
        ),
      ).toBe(true);

      const aiToggle = doc.querySelector(
        '#app-sidebar [data-sidebar-category="AI"] button.nav-folder-toggle',
      );
      expect(aiToggle?.getAttribute('aria-expanded')).toBe(
        String(isAutoExpanded),
      );
      const techToggle = doc.querySelector(
        '#app-sidebar [data-sidebar-category="Tech"] button.nav-folder-toggle',
      );
      expect(techToggle?.getAttribute('aria-expanded')).toBe('false');
    }
  });
});
