import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatSpeechJumpMenuLabels,
  formatSpeechJumpToolbarLabel,
  READER_SPEECH_DESCRIPTION_ID,
} from '#lib/utils/reader-tts.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    totalFeeds: 1,
    pausedFeeds: 0,
    feeds: [],
    globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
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

import ArticleList from '#lib/components/ArticleList.svelte';
import KeyboardShortcuts from '#lib/components/KeyboardShortcuts.svelte';
import ReaderPage from '../../routes/articles/[id]/+page.svelte';
import DigestPage from '../../routes/digest/+page.svelte';
import FeedDetailPage from '../../routes/feeds/[id]/+page.svelte';
import SavedPage from '../../routes/saved/+page.svelte';
import SearchPage from '../../routes/search/+page.svelte';

function renderDom(component: any, props: Record<string, unknown>) {
  const { body } = render(component, { props });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  return document;
}

function assertAllVisibleLabelsMatchAccessibleNames(root: Document) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      hidden.remove();
    }
    const visibleText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!visibleText) continue;
    expect(
      hasExactVisibleLabelPrefix(ariaLabel, visibleText),
      `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}"`,
    ).toBe(true);
  }
}

describe('ArticleList and Reader accessible toggle controls', () => {
  beforeEach(() => {
    mockPage.url = new URL('http://localhost/');
    mockPage.data = {
      userId: 'admin',
      sessionId: 'test-session',
      totalFeeds: 1,
      pausedFeeds: 0,
      feeds: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    };
  });

  it('exposes constant Save and Like toggle labels on standard and boost-review cards and omits aria-pressed on one-way actions', () => {
    const sampleArticles = [
      {
        id: 'art-unsaved',
        url: 'https://example.com/1',
        title: 'Quantum Kernel Notes',
        feed_title: 'Systems Daily',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
      },
      {
        id: 'art-saved',
        url: 'https://example.com/2',
        title: 'Compiler Passes',
        feed_title: 'Systems Daily',
        saved: true,
        read: true,
        thumbs_up: true,
        thumbs_down: true,
      },
    ];

    const standardDoc = renderDom(ArticleList, {
      articles: sampleArticles,
      feedbackMode: 'standard',
    });
    assertAllVisibleLabelsMatchAccessibleNames(standardDoc);

    const unsavedBtn = standardDoc.querySelector(
      'button[aria-label="Save Quantum Kernel Notes"]',
    );
    const savedBtn = standardDoc.querySelector(
      'button[aria-label="Save Compiler Passes"]',
    );
    expect(unsavedBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(unsavedBtn?.textContent?.trim()).toBe('Save');
    expect(unsavedBtn?.closest('[data-card-action-cluster]')).not.toBeNull();
    expect(savedBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(savedBtn?.textContent?.trim()).toBe('Save');
    expect(savedBtn?.closest('[data-card-action-cluster]')).not.toBeNull();
    expect(standardDoc.querySelector('[aria-label^="Unsave"]')).toBeNull();

    const unlikedBtn = standardDoc.querySelector(
      'button[aria-label="Like Quantum Kernel Notes"]',
    );
    const likedBtn = standardDoc.querySelector(
      'button[aria-label="Like Compiler Passes"]',
    );
    expect(unlikedBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(unlikedBtn?.closest('[data-card-action-cluster]')).not.toBeNull();
    expect(likedBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(likedBtn?.closest('[data-card-action-cluster]')).not.toBeNull();

    const dislikeBtn = standardDoc.querySelector(
      'button[aria-label="Dislike and hide Quantum Kernel Notes"]',
    );
    expect(dislikeBtn).not.toBeNull();
    expect(dislikeBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(dislikeBtn?.closest('[data-card-action-cluster]')).not.toBeNull();

    expect(
      standardDoc.querySelector(
        'button[aria-label="Dislike and hide Compiler Passes"]',
      ),
    ).toBeNull();
    const restoreBtn = standardDoc.querySelector(
      'button[aria-label="Restore Compiler Passes"]',
    );
    expect(restoreBtn).not.toBeNull();
    expect(restoreBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(restoreBtn?.closest('[data-card-action-cluster]')).not.toBeNull();

    // Standard card overflow menu retains mobile Hide + Share + constant-prefix Mark as read/unread
    expect(
      standardDoc.querySelectorAll('.article-card-body').length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      standardDoc.querySelectorAll(
        'button[aria-label="Hide Quantum Kernel Notes"]',
      ).length,
    ).toBe(2);
    expect(
      standardDoc.querySelector(
        '[data-article-overflow] button[aria-label="Share Quantum Kernel Notes"]',
      ),
    ).not.toBeNull();
    expect(
      standardDoc.querySelector(
        '[data-article-overflow] button[aria-label="Mark as read Quantum Kernel Notes"]',
      ),
    ).not.toBeNull();
    expect(
      standardDoc.querySelector(
        '[data-article-overflow] button[aria-label="Mark as unread Compiler Passes"]',
      ),
    ).not.toBeNull();

    // Saved-only stream cards omit desktop & overflow Hide while keeping constant Save label
    const savedStreamDoc = renderDom(ArticleList, {
      articles: [{ ...sampleArticles[0], saved: 0 }],
      savedOnly: true,
      feedbackMode: 'standard',
    });
    assertAllVisibleLabelsMatchAccessibleNames(savedStreamDoc);
    const savedStreamSaveBtn = savedStreamDoc.querySelector(
      'button[aria-label="Save Quantum Kernel Notes"]',
    );
    expect(savedStreamSaveBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(savedStreamSaveBtn?.textContent?.trim()).toBe('Save');
    expect(
      savedStreamSaveBtn?.closest('[data-card-action-cluster]'),
    ).not.toBeNull();
    expect(
      savedStreamDoc.querySelector(
        'button[aria-label="Hide Quantum Kernel Notes"]',
      ),
    ).toBeNull();

    // History-only stream cards preserve constant visible prefixes and toggle semantics
    const historyStreamDoc = renderDom(ArticleList, {
      articles: [
        {
          ...sampleArticles[1],
          read_at: Date.now() - 60_000,
        },
      ],
      historyOnly: true,
      feedbackMode: 'standard',
    });
    assertAllVisibleLabelsMatchAccessibleNames(historyStreamDoc);
    expect(
      historyStreamDoc
        .querySelector('button[aria-label="Save Compiler Passes"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      historyStreamDoc.querySelector(
        '[data-article-overflow] button[aria-label="Mark as unread Compiler Passes"]',
      ),
    ).not.toBeNull();

    // Boost-review cards
    const boostDoc = renderDom(ArticleList, {
      articles: sampleArticles,
      feedbackMode: 'boost',
    });
    assertAllVisibleLabelsMatchAccessibleNames(boostDoc);

    const boostUnsaved = boostDoc.querySelector(
      'button[aria-label="Save Quantum Kernel Notes"]',
    );
    const boostSaved = boostDoc.querySelector(
      'button[aria-label="Save Compiler Passes"]',
    );
    expect(boostUnsaved?.getAttribute('aria-pressed')).toBe('false');
    expect(boostUnsaved?.textContent?.trim()).toBe('Save');
    expect(boostUnsaved?.closest('[data-card-action-cluster]')).not.toBeNull();
    expect(boostSaved?.getAttribute('aria-pressed')).toBe('true');
    expect(boostSaved?.textContent?.trim()).toBe('Save');
    expect(boostSaved?.closest('[data-card-action-cluster]')).not.toBeNull();

    const keepAndBoost = boostDoc.querySelector(
      'button[aria-label="Keep & boost Compiler Passes"]',
    );
    expect(keepAndBoost).not.toBeNull();
    expect(keepAndBoost?.hasAttribute('aria-pressed')).toBe(false);
    expect(keepAndBoost?.closest('[data-card-action-cluster]')).not.toBeNull();

    // Tab-mode cards expose an accessible Open in reader (?mode=app) link in [data-article-overflow]
    // while keeping direct publisher URLs on a.article-card-link and omitting external overlays.
    expect(
      standardDoc.querySelector('[data-article-overflow] a[href*="mode=app"]'),
    ).toBeNull();

    mockPage.url = new URL('http://localhost/inbox');
    const tabModeDoc = renderDom(ArticleList, {
      articles: [
        {
          ...sampleArticles[0],
          feed_open_mode: 'tab',
        },
        sampleArticles[1],
      ],
      feedbackMode: 'standard',
    });
    assertAllVisibleLabelsMatchAccessibleNames(tabModeDoc);

    const cardLink = tabModeDoc.querySelector(
      '#article-art-unsaved a.article-card-link',
    );
    expect(cardLink?.getAttribute('href')).toBe('https://example.com/1');
    expect(cardLink?.getAttribute('target')).toBe('_blank');

    const readerOverflowLink = tabModeDoc.querySelector(
      '#article-art-unsaved [data-article-overflow] a[aria-label="Open in reader Quantum Kernel Notes"]',
    );
    expect(readerOverflowLink).not.toBeNull();
    expect(readerOverflowLink?.getAttribute('href')).toBe(
      '/articles/art-unsaved?mode=app&from=%2F',
    );
    expect(readerOverflowLink?.textContent?.trim()).toBe('Open in reader');
    expect(
      tabModeDoc.querySelector(
        '#article-art-saved [data-article-overflow] a[href*="mode=app"]',
      ),
    ).toBeNull();
  });

  it('exposes accurate constant labels and aria-pressed states in the reader toolbar and overflow menu', () => {
    mockPage.url = new URL('http://localhost/articles/a1');

    const unreadUnsavedDoc = renderDom(ReaderPage, {
      data: {
        article: {
          id: 'a1',
          url: 'https://example.com/a1',
          title: 'Reader Accessibility',
          content: '<p>Body text</p>',
          saved: false,
          read: false,
          thumbs_up: false,
          thumbs_down: false,
          hidden: false,
          explicitly_hidden: false,
        },
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(unreadUnsavedDoc);

    expect(
      unreadUnsavedDoc
        .querySelector('button[aria-label="Save article"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    const unreadToggle = unreadUnsavedDoc.querySelector(
      'button[aria-label="Read article"]',
    );
    expect(unreadToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(unreadToggle?.className).not.toContain('reader-bar-btn-read');

    const unlikedToggle = unreadUnsavedDoc.querySelector(
      'button[aria-label="Like article"]',
    );
    expect(unlikedToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(unlikedToggle?.textContent?.trim()).toBe('Like');

    const listenBtn = unreadUnsavedDoc.querySelector(
      'button[aria-label="Listen to article"]',
    );
    expect(listenBtn).not.toBeNull();
    expect(listenBtn?.getAttribute('type')).toBe('button');
    expect(listenBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(listenBtn?.hasAttribute('disabled')).toBe(false);
    expect(listenBtn?.textContent?.trim()).toBe('Listen');
    expect(
      unreadUnsavedDoc.querySelector('button[aria-label="Stop reading aloud"]'),
    ).toBeNull();

    const idleToolbarListen = unreadUnsavedDoc.querySelector(
      'button[aria-label="Read article aloud"]',
    );
    expect(idleToolbarListen).not.toBeNull();
    expect(idleToolbarListen?.getAttribute('type')).toBe('button');
    expect(idleToolbarListen?.hasAttribute('aria-pressed')).toBe(false);
    expect(idleToolbarListen?.hasAttribute('disabled')).toBe(false);

    const slowerBtn = unreadUnsavedDoc.querySelector(
      'button[aria-label="Slower speech speed"]',
    );
    const fasterBtn = unreadUnsavedDoc.querySelector(
      'button[aria-label="Faster speech speed"]',
    );
    expect(slowerBtn?.textContent?.trim()).toBe('Slower');
    expect(slowerBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(fasterBtn?.textContent?.trim()).toBe('Faster');
    expect(fasterBtn?.hasAttribute('aria-pressed')).toBe(false);

    const hidePlainBtn = unreadUnsavedDoc.querySelector(
      'button[aria-label="Hide article"]',
    );
    expect(hidePlainBtn).not.toBeNull();
    expect(hidePlainBtn?.hasAttribute('aria-pressed')).toBe(false);

    const dislikePlainBtn = unreadUnsavedDoc.querySelector(
      'button[aria-label="Dislike and hide article"]',
    );
    expect(dislikePlainBtn).not.toBeNull();
    expect(dislikePlainBtn?.hasAttribute('aria-pressed')).toBe(false);

    // Saved + Read + Liked state
    const activeDoc = renderDom(ReaderPage, {
      data: {
        article: {
          id: 'a2',
          url: 'https://example.com/a2',
          title: 'Saved Read Liked Story',
          content: '<p>Body text</p>',
          saved: true,
          read: true,
          thumbs_up: true,
          thumbs_down: false,
          hidden: false,
          explicitly_hidden: false,
        },
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(activeDoc);

    expect(
      activeDoc
        .querySelector('button[aria-label="Save article"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    const readToggle = activeDoc.querySelector(
      'button[aria-label="Read article"]',
    );
    expect(readToggle?.getAttribute('aria-pressed')).toBe('true');
    expect(readToggle?.className).toContain('reader-bar-btn-read');

    const likedToggle = activeDoc.querySelector(
      'button[aria-label="Like article"]',
    );
    expect(likedToggle?.getAttribute('aria-pressed')).toBe('true');
    expect(likedToggle?.textContent?.trim()).toBe('Like');
    expect(activeDoc.querySelector('[aria-label="Unsave article"]')).toBeNull();
    expect(activeDoc.querySelector('[aria-label="Remove like"]')).toBeNull();

    const activeSpeechDesc = activeDoc.getElementById(
      READER_SPEECH_DESCRIPTION_ID,
    );
    expect(activeSpeechDesc).not.toBeNull();
    expect(activeSpeechDesc?.hasAttribute('data-tts-ignore')).toBe(true);
    expect(activeSpeechDesc?.textContent).toBe('');

    const speechStatusEl = activeDoc.getElementById('reader-tts-status');
    expect(speechStatusEl?.getAttribute('role')).toBe('status');
    expect(speechStatusEl?.getAttribute('aria-live')).toBe('polite');
    expect(speechStatusEl?.hasAttribute('data-tts-ignore')).toBe(true);
    expect(speechStatusEl?.textContent?.trim()).toBe('');

    // Verify archive mode keeps speech state nodes while iframe mode omits them
    mockPage.url = new URL('http://localhost/articles/a2?mode=archive');
    const archiveDoc = renderDom(ReaderPage, {
      data: {
        article: {
          id: 'a2',
          url: 'https://example.com/a2',
          title: 'Archived Story',
          content: '<p>Archived body</p>',
        },
      },
    });
    expect(
      archiveDoc.getElementById(READER_SPEECH_DESCRIPTION_ID),
    ).not.toBeNull();
    expect(archiveDoc.getElementById('reader-tts-status')).not.toBeNull();

    mockPage.url = new URL('http://localhost/articles/a2?mode=iframe');
    const iframeDoc = renderDom(ReaderPage, {
      data: {
        article: {
          id: 'a2',
          url: 'https://example.com/a2',
          title: 'Embedded Story',
          content: '<p>Embedded body</p>',
        },
      },
    });
    expect(iframeDoc.getElementById(READER_SPEECH_DESCRIPTION_ID)).toBeNull();
    expect(iframeDoc.getElementById('reader-tts-status')).toBeNull();

    // Jump button block count labels satisfy WCAG 2.5.3 Label in Name
    for (const [index, total] of [
      [0, 1],
      [2, 9],
      [11, 12],
    ] as const) {
      const toolbarLabel = formatSpeechJumpToolbarLabel(index, total);
      expect(toolbarLabel).toBe(
        `Jump to spoken block (${index + 1} of ${total})`,
      );
      const menuLabels = formatSpeechJumpMenuLabels(index, total);
      expect(menuLabels.visibleLabel).toBe(`Jump (${index + 1}/${total})`);
      expect(
        hasExactVisibleLabelPrefix(
          menuLabels.ariaLabel,
          menuLabels.visibleLabel,
        ),
      ).toBe(true);
    }

    // Reader controls expose aria-disabled/aria-busy instead of native disabled
    const fetchFullTextBtn = Array.from(
      unreadUnsavedDoc.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Fetch full text');
    expect(fetchFullTextBtn).toBeDefined();
    expect(fetchFullTextBtn?.hasAttribute('disabled')).toBe(false);
    expect(fetchFullTextBtn?.getAttribute('aria-disabled')).toBe('false');
    expect(fetchFullTextBtn?.getAttribute('aria-busy')).toBe('false');

    for (const selector of [
      'button[aria-label="Save article"]',
      'button[aria-label="Read article"]',
      'button[aria-label="Like article"]',
      'button[aria-label="Dislike and hide article"]',
      'button[aria-label="Slower speech speed"]',
      'button[aria-label="Faster speech speed"]',
      'button[aria-label="Hide article"]',
    ]) {
      const btn = unreadUnsavedDoc.querySelector(selector);
      expect(btn, `Expected ${selector} to exist`).not.toBeNull();
      expect(
        btn?.hasAttribute('disabled'),
        `Expected ${selector} not to render native disabled`,
      ).toBe(false);
      expect(btn?.getAttribute('aria-disabled')).toBe('false');
    }
    expect(
      unreadUnsavedDoc
        .querySelector('button[aria-label="Save article"]')
        ?.getAttribute('aria-busy'),
    ).toBe('false');
    expect(
      unreadUnsavedDoc
        .querySelector('button[aria-label="Read article"]')
        ?.getAttribute('aria-busy'),
    ).toBe('false');
  });

  it('omits aria-pressed on Restore article across manual hides, auto-hides, and dislikes', () => {
    mockPage.url = new URL('http://localhost/articles/hidden-1');

    const cases = [
      {
        label: 'manual hide',
        hidden: true,
        explicitly_hidden: true,
        thumbs_down: false,
        rejected: false,
        locked: true,
      },
      {
        label: 'auto-hide',
        hidden: true,
        explicitly_hidden: false,
        thumbs_down: false,
        rejected: false,
        locked: false,
      },
      {
        label: 'dislike',
        hidden: true,
        explicitly_hidden: false,
        thumbs_down: true,
        rejected: true,
        locked: true,
      },
    ];

    for (const scenario of cases) {
      const doc = renderDom(ReaderPage, {
        data: {
          article: {
            id: `art-${scenario.label}`,
            url: 'https://example.com/hidden',
            title: `Hidden via ${scenario.label}`,
            content: '<p>Hidden body</p>',
            saved: false,
            read: true,
            thumbs_up: false,
            ...scenario,
          },
        },
      });
      assertAllVisibleLabelsMatchAccessibleNames(doc);

      const restoreBtn = doc.querySelector(
        'button[aria-label="Restore article"]',
      );
      expect(
        restoreBtn,
        `Missing Restore button for ${scenario.label}`,
      ).not.toBeNull();
      expect(restoreBtn?.hasAttribute('aria-pressed')).toBe(false);
      expect(restoreBtn?.hasAttribute('disabled')).toBe(false);
      expect(restoreBtn?.getAttribute('aria-disabled')).toBe('false');
      expect(restoreBtn?.textContent?.trim()).toBe('Restore');

      const likeBtn = doc.querySelector('button[aria-label="Like article"]');
      expect(likeBtn?.hasAttribute('disabled')).toBe(false);
      expect(likeBtn?.getAttribute('aria-disabled')).toBe(
        scenario.locked ? 'true' : 'false',
      );

      const dislikeBtn = doc.querySelector(
        'button[aria-label="Dislike and hide article"]',
      );
      expect(dislikeBtn?.hasAttribute('aria-pressed')).toBe(false);
      expect(dislikeBtn?.hasAttribute('disabled')).toBe(false);
      expect(dislikeBtn?.getAttribute('aria-disabled')).toBe(
        scenario.locked ? 'true' : 'false',
      );
    }
  });

  it('reuses ToggleButton with constant visible labels on search pins and feed show-hidden controls alongside StreamHeader and FeedToolbar', () => {
    mockPage.url = new URL('http://localhost/search');
    mockPage.data = {
      ...mockPage.data,
      pinnedSearches: [
        {
          id: 'ss-1',
          name: 'TypeScript',
          query: 'typescript',
          sort: 'recent',
          pinned: true,
          unreadCount: 2,
          totalCount: 5,
        },
        {
          id: 'ss-2',
          name: 'Rust',
          query: 'rust',
          sort: 'recent',
          pinned: false,
          unreadCount: 0,
          totalCount: 3,
        },
      ],
    };

    const searchDoc = renderDom(SearchPage, {});
    assertAllVisibleLabelsMatchAccessibleNames(searchDoc);

    const searchHeader = searchDoc.querySelector('header');
    expect(searchHeader?.className).toContain('lg:flex-row');
    expect(
      searchDoc.querySelector('[aria-label="Sort search results"]'),
    ).not.toBeNull();

    const pinnedToggle = searchDoc.querySelector(
      'button[aria-label="Pin saved search TypeScript"]',
    );
    expect(pinnedToggle).not.toBeNull();
    expect(pinnedToggle?.id).toBe('saved-search-pin-ss-1');
    expect(pinnedToggle?.getAttribute('data-saved-search-pin')).toBe('ss-1');
    expect(pinnedToggle?.getAttribute('aria-pressed')).toBe('true');
    expect(pinnedToggle?.getAttribute('aria-busy')).toBe('false');
    expect(pinnedToggle?.getAttribute('aria-disabled')).toBe('false');
    expect(pinnedToggle?.textContent?.trim()).toBe('Pin');

    const unpinnedToggle = searchDoc.querySelector(
      'button[aria-label="Pin saved search Rust"]',
    );
    expect(unpinnedToggle).not.toBeNull();
    expect(unpinnedToggle?.id).toBe('saved-search-pin-ss-2');
    expect(unpinnedToggle?.getAttribute('data-saved-search-pin')).toBe('ss-2');
    expect(unpinnedToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(unpinnedToggle?.getAttribute('aria-busy')).toBe('false');
    expect(unpinnedToggle?.getAttribute('aria-disabled')).toBe('false');
    expect(unpinnedToggle?.textContent?.trim()).toBe('Pin');

    const baseFeedData = {
      feed: {
        id: 'f1',
        title: 'Systems Feed',
        url: 'https://example.com/rss',
        enabled: true,
        error_count: 0,
      },
      articles: [],
      totalPages: 1,
      currentPage: 1,
      unreadOnly: false,
      sort: 'recent',
      proxyConfigured: false,
    };

    mockPage.url = new URL('http://localhost/feeds/f1');
    const normalFeedDoc = renderDom(FeedDetailPage, {
      data: {
        ...baseFeedData,
        showHiddenContent: false,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(normalFeedDoc);

    const normalHeader = normalFeedDoc.querySelector('header');
    expect(normalHeader?.className).toContain('lg:flex-row');
    expect(
      normalFeedDoc.querySelector('[aria-label="Filter feed articles"]'),
    ).not.toBeNull();
    expect(
      normalFeedDoc.querySelector('[aria-label="Sort feed articles"]'),
    ).not.toBeNull();

    const unpressedHiddenToggle = normalFeedDoc.querySelector(
      'button[aria-label="Show hidden articles"]',
    );
    expect(unpressedHiddenToggle).not.toBeNull();
    expect(unpressedHiddenToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(unpressedHiddenToggle?.textContent?.trim()).toBe('Show hidden');
    expect(unpressedHiddenToggle?.className).toContain('h-10');
    expect(unpressedHiddenToggle?.className).toContain('w-10');
    expect(unpressedHiddenToggle?.className).toContain('lg:w-auto');
    expect(unpressedHiddenToggle?.className).toContain('lg:gap-2');
    expect(unpressedHiddenToggle?.className).toContain('lg:px-3.5');
    expect(
      unpressedHiddenToggle?.querySelector('span.hidden.lg\\:inline')
        ?.textContent,
    ).toBe('Show hidden');

    mockPage.url = new URL('http://localhost/feeds/f1?showHidden=1');
    const feedDoc = renderDom(FeedDetailPage, {
      data: {
        ...baseFeedData,
        showHiddenContent: true,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(feedDoc);

    const showHiddenToggle = feedDoc.querySelector(
      'button[aria-label="Show hidden articles"]',
    );
    expect(showHiddenToggle).not.toBeNull();
    expect(showHiddenToggle?.getAttribute('aria-pressed')).toBe('true');
    expect(showHiddenToggle?.textContent?.trim()).toBe('Show hidden');
    expect(
      showHiddenToggle?.querySelector('span.hidden.lg\\:inline')?.textContent,
    ).toBe('Show hidden');
  });

  it('exposes constant Save, Read, and Like ToggleButton labels on /digest triage groups and omits aria-pressed on Hide and Dislike', () => {
    mockPage.url = new URL(
      'http://localhost/digest?category=Work&signature=snap-1',
    );
    mockPage.data = {
      ...mockPage.data,
      feedCategories: ['Work'],
      feeds: [{ id: 'f-work', title: 'Work Feed', category: 'Work' }],
    };

    const firstArticle = {
      id: 'dig-1',
      feed_id: 'f-work',
      feed_title: 'Work Feed',
      feed_category: 'Work',
      url: 'https://example.com/dig-1',
      title: 'Fresh Briefing Signal',
      saved: 0,
      read: 0,
      hidden: 0,
      thumbs_up: 0,
      thumbs_down: 0,
      published_at: 1_700_000_000_000,
      fetched_at: 1_700_000_000_000,
    };
    const secondArticle = {
      id: 'dig-2',
      feed_id: 'f-work',
      feed_title: 'Work Feed',
      feed_category: 'Work',
      url: 'https://example.com/dig-2',
      title: 'Saved Briefing Signal',
      saved: 1,
      read: 1,
      hidden: 0,
      thumbs_up: 1,
      thumbs_down: 0,
      published_at: 1_700_000_000_000,
      fetched_at: 1_700_000_000_000,
    };

    const digestDoc = renderDom(DigestPage, {
      data: {
        generatedAt: 1_700_000_100_000,
        windowDays: 7,
        windowStart: 1_699_395_300_000,
        windowEnd: 1_700_000_100_000,
        limit: 60,
        category: 'Work',
        feedId: null,
        signature: 'snap-1',
        isHistorical: true,
        cacheHit: true,
        aiEnabled: false,
        aiGenerated: false,
        synthesisStatus: 'heuristic',
        totalFeeds: 1,
        totalArticles: 2,
        unreadArticles: 1,
        savedArticles: 1,
        deduplicatedArticles: 2,
        headline: 'Work Briefing',
        summary: 'Summary of Work stories.',
        takeaways: [],
        briefing: {
          headline: 'Work Briefing',
          summary: 'Summary of Work stories.',
          topSignal: [
            {
              article: firstArticle,
              reason: 'Top signal reason',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: ['dig-1'],
            },
            {
              article: secondArticle,
              reason: 'Second signal reason',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: ['dig-2'],
            },
          ],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
        },
        topStories: [],
        missedStories: [],
        themes: [],
        activeFeeds: [{ feedId: 'f-work', title: 'Work Feed', count: 2 }],
        inclusionCounts: {
          eligibleArticles: 2,
          read: 1,
          unread: 1,
          visibleUnread: 1,
          saved: 1,
          hiddenRead: 0,
          excludedHiddenUnread: 0,
          excludedThumbsDown: 0,
          excludedRejected: 0,
          deduplicatedArticles: 2,
          duplicateArticles: 0,
        },
        allArticles: [firstArticle, secondArticle],
        history: [],
      },
    });

    for (const group of digestDoc.querySelectorAll(
      '[role="group"][aria-label^="Triage actions for "]',
    )) {
      for (const btn of group.querySelectorAll('button')) {
        const ariaLabel = btn.getAttribute('aria-label') ?? '';
        const visibleText = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
        expect(
          hasExactVisibleLabelPrefix(ariaLabel, visibleText),
          `Expected "${ariaLabel}" to start with "${visibleText}"`,
        ).toBe(true);
      }
    }

    const resetScopeBtn = digestDoc.querySelector(
      'button[aria-label="All feeds — reset briefing scope"]',
    );
    expect(resetScopeBtn?.textContent?.trim()).toBe('All feeds');

    expect(
      digestDoc
        .querySelector('button[aria-label="Save Fresh Briefing Signal"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      digestDoc
        .querySelector('button[aria-label="Save Saved Briefing Signal"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(digestDoc.querySelector('[aria-label^="Unsave "]')).toBeNull();

    expect(
      digestDoc
        .querySelector('button[aria-label="Read Fresh Briefing Signal"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      digestDoc
        .querySelector('button[aria-label="Read Saved Briefing Signal"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    expect(
      digestDoc
        .querySelector('button[aria-label="Like Fresh Briefing Signal"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      digestDoc
        .querySelector('button[aria-label="Like Saved Briefing Signal"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    expect(
      digestDoc
        .querySelector('button[aria-label="Hide Fresh Briefing Signal"]')
        ?.hasAttribute('aria-pressed'),
    ).toBe(false);
    expect(
      digestDoc
        .querySelector(
          'button[aria-label="Dislike and hide Saved Briefing Signal"]',
        )
        ?.hasAttribute('aria-pressed'),
    ).toBe(false);
  });

  it('renders SavedPage with Search saved link, compact single-row All/Unread tabs, and ArticleSortPills matching WCAG 2.5.3 labels', () => {
    mockPage.url = new URL('http://localhost/saved');
    const savedDefaultDoc = renderDom(SavedPage, {
      data: {
        articles: [
          {
            id: 'saved-1',
            url: 'https://example.com/saved-1',
            title: 'Saved Systems Essay',
            feed_title: 'Systems Daily',
            saved: 1,
            read: 0,
            thumbs_up: 0,
            thumbs_down: 0,
          },
        ],
        page: 1,
        totalPages: 1,
        totalArticles: 1,
        initialHasMore: false,
        nextCursor: null,
        unreadOnly: false,
        sort: 'newest',
        snapshotAt: 1_700_000_000_000,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(savedDefaultDoc);

    const searchSavedLink = savedDefaultDoc.querySelector(
      'a[href="/search?q=is%3Asaved"]',
    );
    expect(searchSavedLink).not.toBeNull();
    expect(searchSavedLink?.textContent?.trim()).toBe('Search saved');

    const filterGroup = savedDefaultDoc.querySelector(
      '[role="group"][aria-label="Filter saved articles"]',
    );
    expect(filterGroup).not.toBeNull();
    const filterButtons = Array.from(
      filterGroup!.querySelectorAll<HTMLButtonElement>('button'),
    );
    expect(filterButtons.map((btn) => btn.textContent?.trim())).toEqual([
      'All',
      'Unread',
      'In progress',
    ]);
    expect(filterButtons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(filterButtons[1]?.getAttribute('aria-pressed')).toBe('false');
    expect(filterButtons[2]?.getAttribute('aria-pressed')).toBe('false');

    const sortSelect = savedDefaultDoc.querySelector<HTMLSelectElement>(
      'select[aria-label="Sort saved articles"]',
    );
    expect(sortSelect).not.toBeNull();
    expect(
      Array.from(sortSelect!.options).map((opt) => opt.textContent?.trim()),
    ).toEqual(['Newest', 'Ranked', 'Oldest']);
    expect(sortSelect!.value).toBe('newest');

    // Unread + Ranked state updates pressed states across filter tabs and sort pills
    mockPage.url = new URL('http://localhost/saved?unread=1&sort=ranked');
    const savedUnreadRankedDoc = renderDom(SavedPage, {
      data: {
        articles: [],
        page: 1,
        totalPages: 1,
        totalArticles: 0,
        initialHasMore: false,
        nextCursor: null,
        unreadOnly: true,
        sort: 'ranked',
        snapshotAt: 1_700_000_000_000,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(savedUnreadRankedDoc);
    const activeFilterButtons = Array.from(
      savedUnreadRankedDoc.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Filter saved articles"] button',
      ),
    );
    expect(activeFilterButtons[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(activeFilterButtons[1]?.getAttribute('aria-pressed')).toBe('true');
    const activeSortSelect =
      savedUnreadRankedDoc.querySelector<HTMLSelectElement>(
        'select[aria-label="Sort saved articles"]',
      );
    expect(activeSortSelect?.value).toBe('ranked');
  });

  it('documents Shift + K and Shift + J in KeyboardShortcuts Article List section alongside existing shortcuts', () => {
    const shortcutsDoc = renderDom(KeyboardShortcuts, { open: true });
    const sections = Array.from(shortcutsDoc.querySelectorAll('section'));
    const listSection = sections.find(
      (sec) => sec.querySelector('h4')?.textContent?.trim() === 'Article List',
    );
    expect(listSection).toBeDefined();
    const keys = Array.from(listSection!.querySelectorAll('kbd')).map((el) =>
      el.textContent?.trim(),
    );
    expect(keys).toContain('m');
    expect(keys).toContain('Shift + K');
    expect(keys).toContain('Shift + J');
    expect(keys).toContain('Shift + A');
    expect(keys).toContain('Shift + S');
    expect(keys).toContain('j');
    expect(keys).toContain('k');
    expect(keys).toContain('o');
  });

  it('documents e shortcut for inline article expansion in KeyboardShortcuts Article List section', () => {
    const shortcutsDoc = renderDom(KeyboardShortcuts, { open: true });
    const sections = Array.from(shortcutsDoc.querySelectorAll('section'));
    const listSection = sections.find(
      (sec) => sec.querySelector('h4')?.textContent?.trim() === 'Article List',
    );
    expect(listSection).toBeDefined();
    const keys = Array.from(listSection!.querySelectorAll('kbd')).map((el) =>
      el.textContent?.trim(),
    );
    expect(keys).toContain('e');
    expect(listSection!.textContent).toContain(
      'Expand or collapse focused article inline',
    );
  });

  it('documents t and z in Article List and t, z, and e in Article Reader sections of KeyboardShortcuts', () => {
    const shortcutsDoc = renderDom(KeyboardShortcuts, { open: true });
    const sections = Array.from(shortcutsDoc.querySelectorAll('section'));
    const listSection = sections.find(
      (sec) => sec.querySelector('h4')?.textContent?.trim() === 'Article List',
    );
    const readerSection = sections.find(
      (sec) =>
        sec.querySelector('h4')?.textContent?.trim() === 'Article Reader',
    );
    expect(listSection).toBeDefined();
    expect(readerSection).toBeDefined();

    const listKeys = Array.from(listSection!.querySelectorAll('kbd')).map(
      (el) => el.textContent?.trim(),
    );
    expect(listKeys).toContain('t');
    expect(listKeys).toContain('z');

    const readerKeys = Array.from(readerSection!.querySelectorAll('kbd')).map(
      (el) => el.textContent?.trim(),
    );
    expect(readerKeys).toContain('t');
    expect(readerKeys).toContain('z');
    expect(readerKeys).toContain('e');
    expect(readerKeys).toContain('Shift+N');
  });
});
