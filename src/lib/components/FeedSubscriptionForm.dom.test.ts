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
    expect(submitBtn.hasAttribute('disabled')).toBe(false);
    expect(submitBtn.getAttribute('aria-disabled')).toBe('true');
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
    const extractionToggle = env.document.getElementById(
      'modal-feed-extraction-toggle',
    ) as HTMLButtonElement;
    expect(extractionToggle).toBeTruthy();
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');
    expect(extractionToggle.textContent).not.toContain('Configured');
    expect(
      env.document.getElementById('modal-feed-fetch-full-text'),
    ).toBeNull();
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

    // Submit button is aria-disabled (focusable) and resubmitting does not retry the POST
    const submitBtn = env.container.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.hasAttribute('disabled')).toBe(false);
    expect(submitBtn.getAttribute('aria-disabled')).toBe('true');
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

  it('times out read-only preview lookups at 30s, but lets POST /api/feeds settlement complete past 30s without client abort, false failure, or retry state', async () => {
    vi.useFakeTimers();
    try {
      const onSuccess = vi.fn();

      // 1. Read-only lookup (/api/feeds/preview) uses 30s timeout and surfaces lookup timeout error
      csrfMocks.fetchWithCsrf.mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal; timeoutMs?: number }) => {
          expect(init?.timeoutMs).toBe(30_000);
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        },
      );

      mounted = mount(FeedSubscriptionForm, {
        target: env.container,
        props: {
          idPrefix: 'modal-feed',
          onSuccess,
        },
      });
      flushSync();

      const input = env.document.getElementById(
        'modal-feed-url',
      ) as HTMLInputElement;
      setInputValue(input, 'slow-site.example.com');
      flushSync();

      const form = env.container.querySelector('form') as HTMLFormElement;
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();

      await vi.advanceTimersByTimeAsync(30_000);
      flushSync();
      await tick();

      expect(
        env.document.getElementById('modal-feed-error')?.textContent,
      ).toContain('Feed discovery timed out. Check the URL and try again.');

      // 2. Preview succeeds; confirming POST /api/feeds uses timeoutMs: null with no AbortSignal
      // and settles cleanly even if server commit/ingestion takes > 30s
      let resolveMutation!: (res: Response) => void;
      let mutationInit:
        | { body?: string; signal?: AbortSignal; timeoutMs?: number | null }
        | undefined;
      csrfMocks.fetchWithCsrf
        .mockResolvedValueOnce(
          Response.json({
            requestedUrl: 'https://slow-site.example.com',
            sourceType: 'rss',
            candidates: [
              makePreviewCandidate({
                url: 'https://slow-site.example.com/feed',
                title: 'JSON Dispatch',
                format: 'json',
                type: 'json',
                hasStreamTitle: true,
              }),
            ],
          }),
        )
        .mockImplementationOnce(
          (
            _url: string,
            init?: {
              body?: string;
              signal?: AbortSignal;
              timeoutMs?: number | null;
            },
          ) => {
            mutationInit = init;
            return new Promise<Response>((resolve) => {
              resolveMutation = resolve;
            });
          },
        );

      // Submit again to get preview
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await vi.waitFor(() => {
        flushSync();
        expect(env.container.textContent).toContain('Feed preview');
      });
      await tick();
      flushSync();

      // Confirm subscription -> triggers POST /api/feeds
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();

      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(3);
      expect(mutationInit?.timeoutMs).toBeNull();
      expect(mutationInit?.signal).toBeUndefined();
      expect(JSON.parse(String(mutationInit?.body))).toEqual({
        url: 'https://slow-site.example.com/feed',
        title: '',
        category: '',
        discover: false,
        candidateTitle: 'JSON Dispatch',
      });

      // Advance past 35s (> 30s lookup timeout): mutation must NOT abort or show a false timeout/failure!
      await vi.advanceTimersByTimeAsync(35_000);
      flushSync();
      expect(env.document.getElementById('modal-feed-error')).toBeNull();
      expect(onSuccess).not.toHaveBeenCalled();

      // Server commits and responds 201 after 35s
      resolveMutation(
        Response.json(
          {
            feed: {
              id: 'feed-committed-late',
              url: 'https://slow-site.example.com/feed',
              title: 'JSON Dispatch',
              category: '',
            },
          },
          { status: 201 },
        ),
      );

      await vi.waitFor(() => {
        flushSync();
        expect(onSuccess).toHaveBeenCalledTimes(1);
      });
      await tick();
      flushSync();

      // Form is reset, no false failure banner, submit disabled so user is not encouraged to retry
      expect(env.document.getElementById('modal-feed-error')).toBeNull();
      const resetInput = env.document.getElementById(
        'modal-feed-url',
      ) as HTMLInputElement;
      expect(resetInput.value).toBe('');
      const submitBtn = env.container.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      expect(submitBtn.hasAttribute('disabled')).toBe(false);
      expect(submitBtn.getAttribute('aria-disabled')).toBe('true');

      // 3. Unmounting while POST /api/feeds is settling does not abort the mutation
      // and late 201 resolution still delivers onSuccess cleanly without DOM errors
      let resolveUnmountedMutation!: (res: Response) => void;
      let unmountedMutationInit:
        { signal?: AbortSignal; timeoutMs?: number | null } | undefined;
      csrfMocks.fetchWithCsrf
        .mockResolvedValueOnce(
          Response.json({
            requestedUrl: 'https://second.example.com/rss.xml',
            sourceType: 'rss',
            candidates: [
              makePreviewCandidate({
                url: 'https://second.example.com/rss.xml',
                title: 'Second Stream',
              }),
            ],
          }),
        )
        .mockImplementationOnce(
          (
            _url: string,
            init?: { signal?: AbortSignal; timeoutMs?: number | null },
          ) => {
            unmountedMutationInit = init;
            return new Promise<Response>((resolve) => {
              resolveUnmountedMutation = resolve;
            });
          },
        );

      setInputValue(resetInput, 'second.example.com/rss.xml');
      flushSync();
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await vi.waitFor(() => {
        flushSync();
        expect(env.container.textContent).toContain('Feed preview');
      });
      await tick();
      flushSync();

      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();
      expect(unmountedMutationInit?.timeoutMs).toBeNull();
      expect(unmountedMutationInit?.signal).toBeUndefined();

      await unmount(mounted);
      mounted = null;

      resolveUnmountedMutation(
        Response.json(
          {
            feed: {
              id: 'feed-after-unmount',
              url: 'https://second.example.com/rss.xml',
              title: 'Second Stream',
              category: '',
            },
          },
          { status: 201 },
        ),
      );
      await vi.waitFor(() => {
        expect(onSuccess).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards optional authentication and header fields through preview and confirmation, auto-expands on auth errors, and resets secrets on success', async () => {
    const onSuccess = vi.fn();
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'Username cannot contain colons.',
            field: 'auth_username',
          },
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://members.example.com',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://members.example.com/private.xml',
              title: 'Members Dispatch',
              hasStreamTitle: true,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'feed-auth-1',
              url: 'https://members.example.com/private.xml',
              title: 'Members Dispatch',
              category: '',
              has_auth_password: true,
              has_cookie_header: true,
            },
          },
          { status: 201 },
        ),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'modal-feed',
        onSuccess,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'members.example.com');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    // Trigger auth-field server validation error while disclosure is collapsed -> auto-opens
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.document.getElementById('modal-feed-auth-username'),
      ).toBeTruthy();
    });

    const usernameInput = env.document.getElementById(
      'modal-feed-auth-username',
    ) as HTMLInputElement;
    const passwordInput = env.document.getElementById(
      'modal-feed-auth-password',
    ) as HTMLInputElement;
    const cookieInput = env.document.getElementById(
      'modal-feed-cookie-header',
    ) as HTMLInputElement;
    const userAgentInput = env.document.getElementById(
      'modal-feed-user-agent',
    ) as HTMLInputElement;
    expect(usernameInput.getAttribute('aria-invalid')).toBe('true');

    setInputValue(usernameInput, 'member');
    setInputValue(passwordInput, 'member-secret');
    setInputValue(cookieInput, 'sid=tok123');
    setInputValue(userAgentInput, 'CustomReader/2.0');
    flushSync();

    // Preview step with auth fields
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    const [, previewInit] = csrfMocks.fetchWithCsrf.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(previewInit.body))).toEqual({
      url: 'members.example.com',
      auth_username: 'member',
      auth_password: 'member-secret',
      cookie_header: 'sid=tok123',
      user_agent: 'CustomReader/2.0',
    });

    // Confirm step forwards origin_url + auth fields alongside discover: false
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    await tick();
    flushSync();

    const [, confirmInit] = csrfMocks.fetchWithCsrf.mock.calls[2] as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(confirmInit.body))).toEqual({
      url: 'https://members.example.com/private.xml',
      title: '',
      category: '',
      discover: false,
      candidateTitle: 'Members Dispatch',
      origin_url: 'https://members.example.com',
      auth_username: 'member',
      auth_password: 'member-secret',
      cookie_header: 'sid=tok123',
      user_agent: 'CustomReader/2.0',
    });

    // Auth disclosure and secret inputs reset cleanly after saving
    expect(env.document.getElementById('modal-feed-auth-password')).toBeNull();
  });

  it('submits fetch_full_text and css_selector when configured, surfaces css_selector validation errors, and resets both on success', async () => {
    const submittedBodies: Array<Record<string, unknown>> = [];
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://publisher.example.com/rss.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://publisher.example.com/rss.xml',
              title: 'Publisher Dispatch',
            }),
          ],
        }),
      )
      .mockImplementationOnce(
        async (_url: string, init?: { body?: string }) => {
          submittedBodies.push(JSON.parse(String(init?.body)));
          return Response.json(
            {
              error: 'Invalid CSS selector syntax',
              field: 'css_selector',
            },
            { status: 400 },
          );
        },
      )
      .mockImplementationOnce(
        async (_url: string, init?: { body?: string }) => {
          submittedBodies.push(JSON.parse(String(init?.body)));
          return Response.json(
            {
              feed: {
                id: 'feed-fulltext-1',
                url: 'https://publisher.example.com/rss.xml',
                title: 'Publisher Dispatch',
                fetch_full_text: 1,
                css_selector: 'article .entry-content',
              },
            },
            { status: 201 },
          );
        },
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: { idPrefix: 'modal-feed' },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    const extractionToggle = env.document.getElementById(
      'modal-feed-extraction-toggle',
    ) as HTMLButtonElement;
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');
    expect(extractionToggle.textContent).not.toContain('Configured');
    expect(
      env.document.getElementById('modal-feed-extraction-options'),
    ).toBeNull();

    extractionToggle.click();
    flushSync();
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('true');

    const fullTextSwitch = env.document.getElementById(
      'modal-feed-fetch-full-text',
    ) as HTMLButtonElement;
    const cssInput = env.document.getElementById(
      'modal-feed-css-selector',
    ) as HTMLInputElement;

    expect(fullTextSwitch.getAttribute('role')).toBe('switch');
    expect(fullTextSwitch.getAttribute('aria-checked')).toBe('false');
    fullTextSwitch.click();
    setInputValue(urlInput, 'publisher.example.com/rss.xml');
    setInputValue(cssInput, 'article [broken');
    flushSync();
    expect(fullTextSwitch.getAttribute('aria-checked')).toBe('true');
    expect(extractionToggle.textContent).toContain('Configured');

    // Collapse disclosure before previewing so validation error must reopen and focus it
    extractionToggle.click();
    flushSync();
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');
    expect(extractionToggle.textContent).toContain('Configured');
    expect(env.document.getElementById('modal-feed-css-selector')).toBeNull();

    const form = env.container.querySelector('form') as HTMLFormElement;
    const submitBtn = env.document.getElementById(
      'modal-feed-submit',
    ) as HTMLButtonElement;
    submitBtn.focus();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    // First confirm triggers 400 css_selector field error, reopens disclosure, and focuses input
    submitBtn.focus();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(extractionToggle.getAttribute('aria-expanded')).toBe('true');
      const reopenedCssInput = env.document.getElementById(
        'modal-feed-css-selector',
      ) as HTMLInputElement | null;
      expect(reopenedCssInput?.getAttribute('aria-invalid')).toBe('true');
      expect(env.document.activeElement).toBe(reopenedCssInput);
    });
    expect(submittedBodies[0]).toEqual({
      url: 'https://publisher.example.com/rss.xml',
      title: '',
      category: '',
      fetch_full_text: true,
      css_selector: 'article [broken',
      discover: false,
    });

    // Editing css_selector clears aria-invalid and second confirm succeeds
    const reopenedCssInput = env.document.getElementById(
      'modal-feed-css-selector',
    ) as HTMLInputElement;
    setInputValue(reopenedCssInput, '  article .entry-content  ');
    flushSync();
    expect(reopenedCssInput.getAttribute('aria-invalid')).toBeNull();

    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(submittedBodies).toHaveLength(2);
      expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');
      expect(extractionToggle.textContent).not.toContain('Configured');
    });
    expect(submittedBodies[1]).toEqual({
      url: 'https://publisher.example.com/rss.xml',
      title: '',
      category: '',
      fetch_full_text: true,
      css_selector: 'article .entry-content',
      discover: false,
    });

    extractionToggle.click();
    flushSync();
    const resetFullTextSwitch = env.document.getElementById(
      'modal-feed-fetch-full-text',
    ) as HTMLButtonElement;
    const resetCssInput = env.document.getElementById(
      'modal-feed-css-selector',
    ) as HTMLInputElement;
    expect(resetFullTextSwitch.getAttribute('aria-checked')).toBe('false');
    expect(resetCssInput.value).toBe('');
  });

  it('reopens collapsed extraction disclosure and focuses remove_selector on validation error and resets on cancel', async () => {
    csrfMocks.fetchWithCsrf.mockImplementation(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/feeds/preview') {
          return Response.json({
            inputUrl: 'https://publisher.example.com/rss.xml',
            normalizedUrl: 'https://publisher.example.com/rss.xml',
            candidates: [
              makePreviewCandidate({
                url: 'https://publisher.example.com/rss.xml',
                title: 'Publisher Feed',
              }),
            ],
          });
        }
        return Response.json(
          {
            error: 'Invalid remove elements selector',
            field: 'remove_selector',
          },
          { status: 400 },
        );
      },
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: { idPrefix: 'onboarding-feed' },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'onboarding-feed-url',
    ) as HTMLInputElement;
    const extractionToggle = env.document.getElementById(
      'onboarding-feed-extraction-toggle',
    ) as HTMLButtonElement;
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');

    extractionToggle.click();
    flushSync();
    const removeInput = env.document.getElementById(
      'onboarding-feed-remove-selector',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://publisher.example.com/rss.xml');
    setInputValue(removeInput, '.ads, [unclosed');
    flushSync();
    expect(extractionToggle.textContent).toContain('Configured');

    extractionToggle.click();
    flushSync();
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');
    expect(extractionToggle.textContent).toContain('Configured');

    const form = env.container.querySelector('form') as HTMLFormElement;
    const submitBtn = env.document.getElementById(
      'onboarding-feed-submit',
    ) as HTMLButtonElement;
    submitBtn.focus();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    submitBtn.focus();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(extractionToggle.getAttribute('aria-expanded')).toBe('true');
      const reopenedRemoveInput = env.document.getElementById(
        'onboarding-feed-remove-selector',
      ) as HTMLInputElement | null;
      expect(reopenedRemoveInput?.getAttribute('aria-invalid')).toBe('true');
      expect(env.document.activeElement).toBe(reopenedRemoveInput);
    });

    const cancelBtn = Array.from(env.container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    cancelBtn.click();
    await tick();
    flushSync();
    expect(extractionToggle.getAttribute('aria-expanded')).toBe('false');
    expect(extractionToggle.textContent).not.toContain('Configured');
  });

  it('auto-expands auth options and focuses username on HTTP 401/403 preview failures, and forwards use_proxy and open_mode', async () => {
    const onSuccess = vi.fn();
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'HTTP 401 Unauthorized',
            field: 'url',
            httpStatus: 401,
          },
          { status: 422 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://members.example.com/feed.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://members.example.com/feed.xml',
              title: 'Members Feed',
              alreadySubscribed: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'feed-parity-1',
              url: 'https://members.example.com/feed.xml',
              title: 'Members Feed',
              category: '',
            },
          },
          { status: 201 },
        ),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'parity-feed',
        proxyAvailable: true,
        onSuccess,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'parity-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://members.example.com/feed.xml');
    flushSync();

    // Expand extraction/reading options and select open_mode + use_proxy
    const extractionToggle = env.document.getElementById(
      'parity-feed-extraction-toggle',
    ) as HTMLButtonElement;
    extractionToggle.click();
    flushSync();

    const openModeSelect = env.document.getElementById(
      'parity-feed-open-mode',
    ) as HTMLSelectElement;
    expect(openModeSelect).toBeTruthy();
    const options = Array.from(openModeSelect.querySelectorAll('option'));
    const archiveOption = options.find(
      (option) => option.getAttribute('value') === 'archive',
    ) as HTMLOptionElement;
    expect(archiveOption).toBeTruthy();
    for (const option of options) {
      const match = option === archiveOption;
      option.selected = match;
      if (match) {
        option.setAttribute('selected', '');
      } else {
        option.removeAttribute('selected');
      }
    }
    const origQuerySelector = openModeSelect.querySelector.bind(openModeSelect);
    openModeSelect.querySelector = ((selector: string) =>
      selector === ':checked'
        ? archiveOption
        : origQuerySelector(selector)) as typeof openModeSelect.querySelector;
    openModeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const proxySwitch = env.document.getElementById(
      'parity-feed-use-proxy',
    ) as HTMLButtonElement;
    expect(proxySwitch).toBeTruthy();
    expect(proxySwitch.disabled).toBe(false);
    proxySwitch.click();
    flushSync();
    expect(proxySwitch.getAttribute('aria-checked')).toBe('true');

    // Submit -> 401 failure should auto-expand auth section and focus authUsernameInputEl
    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      const usernameInput = env.document.getElementById(
        'parity-feed-auth-username',
      ) as HTMLInputElement | null;
      expect(usernameInput).toBeTruthy();
      expect(env.document.activeElement).toBe(usernameInput);
    });

    const firstPreviewBody = JSON.parse(
      String(csrfMocks.fetchWithCsrf.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(firstPreviewBody.use_proxy).toBe(true);

    // Retry preview -> succeeds, then confirm -> POST /api/feeds includes use_proxy and open_mode
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });

    const createBody = JSON.parse(
      String(csrfMocks.fetchWithCsrf.mock.calls[2]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(createBody.use_proxy).toBe(true);
    expect(createBody.open_mode).toBe('archive');
  });

  it('renders a config-suspended recovery notice with Open feed settings and Open feed links without sending PATCH requests', async () => {
    const onCancel = vi.fn();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        requestedUrl: 'https://private.example.com/feed.xml',
        sourceType: 'rss',
        candidates: [
          makePreviewCandidate({
            url: 'https://private.example.com/feed.xml',
            title: 'Engineering Blog',
            alreadySubscribed: true,
            feedId: 'feed-config-1',
            enabled: true,
            pollSuspendedReason: 'credentials_unreadable',
          }),
        ],
      }),
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'config-suspended-feed',
        onCancel,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'config-suspended-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://private.example.com/feed.xml');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Open feed settings');
    });

    expect(env.container.textContent).toContain(
      'Polling is paused because stored credentials cannot be read. Update settings to resume.',
    );

    const resumeBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Resume');
    expect(resumeBtn).toBeUndefined();

    const settingsLink = Array.from(
      env.container.querySelectorAll<HTMLAnchorElement>('a'),
    ).find((a) => a.textContent?.trim() === 'Open feed settings');
    expect(settingsLink?.getAttribute('href')).toBe(
      '/feeds/feed-config-1?settings=1',
    );

    const openFeedLink = Array.from(
      env.container.querySelectorAll<HTMLAnchorElement>('a'),
    ).find((a) => a.textContent?.trim() === 'Open feed');
    expect(openFeedLink?.getAttribute('href')).toBe('/feeds/feed-config-1');

    settingsLink!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
  });

  it('renders a paused/retryable status notice with a Manage feed handoff link and preserves Open feed for healthy subscribed candidates', async () => {
    const onCancel = vi.fn();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        requestedUrl: 'https://news.example.com',
        sourceType: 'rss',
        candidates: [
          makePreviewCandidate({
            url: 'https://news.example.com/paused.xml',
            title: 'Paused Dispatch',
            alreadySubscribed: true,
            feedId: 'feed-paused-1',
            enabled: false,
            pollSuspendedReason: null,
          }),
          makePreviewCandidate({
            url: 'https://news.example.com/retryable.xml',
            title: 'Retryable Dispatch',
            alreadySubscribed: true,
            feedId: 'feed-retry-1',
            enabled: true,
            pollSuspendedReason: 'error_limit',
          }),
          makePreviewCandidate({
            url: 'https://news.example.com/healthy.xml',
            title: 'Healthy Dispatch',
            alreadySubscribed: true,
            feedId: 'feed-healthy-1',
            enabled: true,
            pollSuspendedReason: null,
          }),
        ],
      }),
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'handoff-feed',
        onCancel,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'handoff-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://news.example.com');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Manage feed');
    });

    const resumeBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Resume');
    expect(resumeBtn).toBeUndefined();

    expect(env.container.textContent).toContain(
      'Polling is paused for this feed. Manage the feed to resume updates.',
    );
    expect(env.container.textContent).toContain(
      'Polling is paused after repeated fetch errors. Manage the feed to resume updates.',
    );

    const links = Array.from(
      env.container.querySelectorAll<HTMLAnchorElement>('a'),
    );
    const managePaused = links.find(
      (a) =>
        a.textContent?.trim() === 'Manage feed' &&
        a.getAttribute('href') === '/feeds/feed-paused-1',
    );
    const manageRetryable = links.find(
      (a) =>
        a.textContent?.trim() === 'Manage feed' &&
        a.getAttribute('href') === '/feeds/feed-retry-1',
    );
    const openHealthy = links.find(
      (a) =>
        a.textContent?.trim() === 'Open feed' &&
        a.getAttribute('href') === '/feeds/feed-healthy-1',
    );

    expect(managePaused).toBeTruthy();
    expect(manageRetryable).toBeTruthy();
    expect(openHealthy).toBeTruthy();

    managePaused!.click();
    manageRetryable!.click();
    openHealthy!.click();
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
  });
});
