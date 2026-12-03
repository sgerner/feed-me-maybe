import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedPreviewCandidate } from '#lib/feed-preview.ts';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

import FeedSubscriptionForm from './FeedSubscriptionForm.svelte';

function makePreviewCandidate(
  overrides: Partial<FeedPreviewCandidate> & { url: string; title: string },
): FeedPreviewCandidate {
  const format = overrides.format ?? overrides.type ?? 'rss';
  return {
    description: '',
    siteUrl: 'https://blog.example.com',
    format,
    type: format,
    alreadySubscribed: false,
    totalItems: 3,
    latestPostAt: Date.now() - 86_400_000,
    recentPostCount30d: 3,
    postsPerWeek: 0.7,
    hasPublishDates: true,
    isDormant: false,
    sampleItems: [],
    ...overrides,
  };
}

describe('FeedSubscriptionForm DOM behavior', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    csrfMocks.fetchWithCsrf.mockReset();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env.cleanup();
  });

  it('renders a schemeless-friendly text URL input and aborts an active request on unmount', async () => {
    const busyStates: boolean[] = [];
    let capturedUrl: string | undefined;
    let capturedSignal: AbortSignal | undefined;
    let capturedTimeoutMs: number | undefined;

    csrfMocks.fetchWithCsrf.mockImplementation(
      (url: string, init?: { signal?: AbortSignal; timeoutMs?: number }) => {
        capturedUrl = url;
        capturedSignal = init?.signal;
        capturedTimeoutMs = init?.timeoutMs;
        return new Promise<Response>(() => {});
      },
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'modal-feed',
        onBusyChange: (busy: boolean) => busyStates.push(busy),
      },
    });
    flushSync();

    const input = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.getAttribute('type')).toBe('text');
    expect(input.getAttribute('inputmode')).toBe('url');
    expect(input.getAttribute('autocapitalize')).toBe('none');
    expect(input.getAttribute('spellcheck')).toBe('false');

    setInputValue(input, 'example.com');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    flushSync();

    expect(capturedUrl).toBe('/api/feeds/preview');
    expect(busyStates).toEqual([true]);
    expect(capturedTimeoutMs).toBe(30_000);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    await unmount(mounted);
    mounted = null;

    expect(capturedSignal?.aborted).toBe(true);
    expect(busyStates).toEqual([true, false]);
  });

  it('disables alreadySubscribed candidate checkboxes, renders candidate descriptions, and selects the first unsubscribed stream', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        requestedUrl: 'https://blog.example.com',
        sourceType: 'rss',
        candidates: [
          makePreviewCandidate({
            url: 'https://blog.example.com/posts.xml',
            title: 'Main Posts',
            type: 'rss',
            format: 'rss',
            description: 'Longform essays and engineering deep dives',
            alreadySubscribed: true,
          }),
          makePreviewCandidate({
            url: 'https://blog.example.com/notes.atom',
            title: 'Short Notes',
            type: 'atom',
            format: 'atom',
            description: 'Daily links and release notes',
            alreadySubscribed: false,
          }),
        ],
      }),
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: { idPrefix: 'modal-feed' },
    });
    flushSync();

    const input = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    setInputValue(input, 'blog.example.com');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="checkbox"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    const checkboxes = Array.from(
      env.container.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    );
    expect(checkboxes[0].disabled).toBe(true);
    expect(checkboxes[0].checked).toBe(false);
    expect(checkboxes[1].disabled).toBe(false);
    expect(checkboxes[1].checked).toBe(true);
    expect(env.document.activeElement).toBe(checkboxes[1]);
    expect(env.container.textContent).toContain(
      'Longform essays and engineering deep dives',
    );
    expect(env.container.textContent).toContain(
      'Daily links and release notes',
    );

    const submitBtn = env.container.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent?.trim()).toBe('Add feed');
  });

  it('clears selectedCandidateUrls, disables submit, shows a notice, and focuses Change URL when all candidates are alreadySubscribed', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        requestedUrl: 'https://blog.example.com',
        sourceType: 'rss',
        candidates: [
          makePreviewCandidate({
            url: 'https://blog.example.com/posts.xml',
            title: 'Main Posts',
            type: 'rss',
            alreadySubscribed: true,
          }),
          makePreviewCandidate({
            url: 'https://blog.example.com/notes.atom',
            title: 'Short Notes',
            type: 'atom',
            alreadySubscribed: true,
          }),
        ],
      }),
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: { idPrefix: 'modal-feed', onCancel: () => undefined },
    });
    flushSync();

    const input = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    setInputValue(input, 'blog.example.com');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="checkbox"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    const checkboxes = Array.from(
      env.container.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    );
    expect(checkboxes.every((box) => box.disabled && !box.checked)).toBe(true);

    const submitBtn = env.container.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(env.container.textContent).toContain('already subscribed to every');

    const buttons = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    );
    const changeUrlBtn = buttons.find((btn) =>
      btn.textContent?.includes('Change URL'),
    );
    expect(changeUrlBtn).toBeTruthy();
    expect(env.document.activeElement).toBe(changeUrlBtn);
  });

  it('handles a rejecting onSuccess callback separately after candidate subscription without showing an add-failure state or retrying POST', async () => {
    const busyStates: boolean[] = [];
    const onSuccess = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to refresh parent view'));

    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://blog.example.com',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://blog.example.com/posts.xml',
              title: 'Main Posts',
              type: 'rss',
              alreadySubscribed: true,
            }),
            makePreviewCandidate({
              url: 'https://blog.example.com/notes.atom',
              title: 'Short Notes',
              type: 'atom',
              alreadySubscribed: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'feed-42',
              url: 'https://blog.example.com/notes.atom',
              title: 'Short Notes',
              category: 'Tech',
            },
          },
          { status: 201 },
        ),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'modal-feed',
        onBusyChange: (busy: boolean) => busyStates.push(busy),
        onSuccess,
      },
    });
    flushSync();

    const input = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    const titleInput = env.document.getElementById(
      'modal-feed-title',
    ) as HTMLInputElement;
    const categoryInput = env.document.getElementById(
      'modal-feed-category',
    ) as HTMLInputElement;
    setInputValue(input, 'blog.example.com');
    setInputValue(titleInput, 'Custom Notes');
    setInputValue(categoryInput, 'Tech');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="checkbox"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    // Confirm the selected unsubscribed candidate
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    await vi.waitFor(() => {
      flushSync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(
        env.document.getElementById('modal-feed-post-save-status'),
      ).toBeTruthy();
    });
    await tick();
    flushSync();

    expect(onSuccess).toHaveBeenCalledWith(
      {
        id: 'feed-42',
        url: 'https://blog.example.com/notes.atom',
        title: 'Short Notes',
        category: 'Tech',
      },
      {
        feeds: [
          {
            id: 'feed-42',
            url: 'https://blog.example.com/notes.atom',
            title: 'Short Notes',
            category: 'Tech',
          },
        ],
        addAnother: false,
      },
    );
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    expect(busyStates).toEqual([true, false, true, false]);

    // Saved feed remains a success: candidate selection and form inputs are cleared, no add-failure alert
    expect(
      env.container.querySelectorAll('input[type="checkbox"]'),
    ).toHaveLength(0);
    expect(env.document.getElementById('modal-feed-error')).toBeNull();
    expect(env.container.querySelector('[role="alert"]')).toBeNull();
    expect(env.container.textContent).not.toContain('Failed to add feed');

    const resetUrlInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    expect(resetUrlInput).toBeTruthy();
    expect(resetUrlInput.value).toBe('');
    expect(resetUrlInput.getAttribute('aria-invalid')).toBeNull();
    expect(titleInput.value).toBe('');
    expect(categoryInput.value).toBe('');
    expect(env.document.activeElement).toBe(resetUrlInput);

    // Refresh/UI failure is reported independently
    const statusBanner = env.document.getElementById(
      'modal-feed-post-save-status',
    ) as HTMLElement;
    expect(statusBanner.getAttribute('role')).toBe('status');
    expect(statusBanner.textContent).toContain(
      'Feed added, but failed to refresh the view.',
    );
    expect(getToasts()).toEqual([
      expect.objectContaining({
        message: 'Feed added, but failed to refresh the view.',
        type: 'warning',
      }),
    ]);

    // Submit button is disabled and resubmitting does not retry the POST
    const submitBtn = env.container.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    submitBtn.click();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    flushSync();
    await tick();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);

    // Typing a new URL clears the post-save refresh status banner, and a single-stream preview+confirm handles a synchronous onSuccess throw without add-failure or retry
    onSuccess.mockImplementationOnce(() => {
      throw new Error('Synchronous consumer error');
    });
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://another.example.com/rss.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://another.example.com/rss.xml',
              title: 'Another Feed',
              alreadySubscribed: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'feed-43',
              url: 'https://another.example.com/rss.xml',
              title: 'Another Feed',
              category: '',
            },
          },
          { status: 201 },
        ),
      );
    setInputValue(resetUrlInput, 'another.example.com');
    flushSync();
    expect(
      env.document.getElementById('modal-feed-post-save-status'),
    ).toBeNull();

    // Preview step
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    // Confirm step
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(onSuccess).toHaveBeenCalledTimes(2);
      expect(
        env.document.getElementById('modal-feed-post-save-status'),
      ).toBeTruthy();
    });
    await tick();
    flushSync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(4);
    const finalUrlInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    expect(finalUrlInput.value).toBe('');
    expect(env.document.getElementById('modal-feed-error')).toBeNull();
    expect(env.container.textContent).not.toContain('Failed to add feed');
  });
});
