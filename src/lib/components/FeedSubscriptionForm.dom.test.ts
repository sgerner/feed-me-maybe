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

const authMocks = vi.hoisted(() => ({
  redirectToLoginOnUnauthorized: vi.fn(async () => undefined),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

vi.mock('#lib/client/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/auth.ts')>();
  return {
    ...actual,
    redirectToLoginOnUnauthorized: authMocks.redirectToLoginOnUnauthorized,
  };
});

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
    authMocks.redirectToLoginOnUnauthorized.mockReset();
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

    expect(env.container.querySelector('button[type="submit"]')).toBeNull();
    expect(env.document.getElementById('modal-feed-title')).toBeNull();
    expect(env.document.getElementById('modal-feed-category')).toBeNull();
    expect(env.document.getElementById('modal-feed-open-mode')).toBeNull();
    expect(
      env.document.getElementById('modal-feed-extraction-toggle'),
    ).toBeNull();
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

  it('renders Open feed and Resume controls for already-subscribed paused/suspended candidates and resumes via PATCH', async () => {
    const onCancel = vi.fn();
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://paused.example.com/feed.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://paused.example.com/feed.xml',
              title: 'Paused Dispatch',
              alreadySubscribed: true,
              feedId: 'feed-paused-1',
              enabled: false,
              pollSuspendedReason: 'HTTP 401 Unauthorized',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          feed: {
            id: 'feed-paused-1',
            enabled: 1,
            poll_suspended_reason: null,
          },
        }),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'resume-feed',
        onCancel,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'resume-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://paused.example.com/feed.xml');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Open feed');
    });

    const openFeedLink = Array.from(
      env.container.querySelectorAll<HTMLAnchorElement>('a'),
    ).find((a) => a.textContent?.trim() === 'Open feed');
    expect(openFeedLink?.getAttribute('href')).toBe('/feeds/feed-paused-1');

    const resumeBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Resume');
    expect(resumeBtn).toBeTruthy();

    resumeBtn!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    });

    expect(csrfMocks.fetchWithCsrf.mock.calls[1]?.[0]).toBe(
      '/api/feeds/feed-paused-1',
    );
    expect(csrfMocks.fetchWithCsrf.mock.calls[1]?.[1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    });
    await vi.waitFor(() => {
      flushSync();
      const remainingResume = Array.from(
        env.container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.trim() === 'Resume');
      expect(remainingResume).toBeUndefined();
    });
  });

  it('hides proxy switch and PROXY_BASE_URL copy when proxyAvailable is false', () => {
    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'no-proxy-feed',
        proxyAvailable: false,
      },
    });
    flushSync();

    expect(env.document.getElementById('no-proxy-feed-use-proxy')).toBeNull();
    expect(env.container.textContent).not.toContain('Fetch through proxy');
    expect(env.container.textContent).not.toContain('PROXY_BASE_URL');
  });

  it('collapses secondary fields under Advanced options in compact mode, shows Configured badge, and auto-expands on 401/403 and invalid CSS selector errors', async () => {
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
          requestedUrl: 'https://compact.example.com/feed.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://compact.example.com/feed.xml',
              title: 'Compact Feed',
              alreadySubscribed: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'Invalid CSS selector syntax',
            field: 'css_selector',
          },
          { status: 400 },
        ),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'compact-feed',
        compact: true,
        proxyAvailable: false,
      },
    });
    flushSync();

    // Compact mode renders Feed URL, concise helper copy, collapsed Advanced options, and Preview feed
    const urlInput = env.document.getElementById(
      'compact-feed-url',
    ) as HTMLInputElement;
    expect(urlInput).toBeTruthy();
    expect(
      env.document
        .getElementById('compact-feed-url-help')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toContain(
      'Works with RSS, Atom, JSON Feed, websites, YouTube, Reddit, Mastodon, or Bluesky.',
    );

    const advancedToggle = env.document.getElementById(
      'compact-feed-advanced-toggle',
    ) as HTMLButtonElement;
    expect(advancedToggle).toBeTruthy();
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(advancedToggle.textContent).not.toContain('Configured');
    expect(env.document.getElementById('compact-feed-title')).toBeNull();
    expect(env.document.getElementById('compact-feed-category')).toBeNull();
    expect(env.document.getElementById('compact-feed-open-mode')).toBeNull();
    expect(
      env.document.getElementById('compact-feed-extraction-toggle'),
    ).toBeNull();

    // Expanding Advanced options reveals secondary fields (still hiding unavailable proxy switch)
    advancedToggle.click();
    flushSync();
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
    const categoryInput = env.document.getElementById(
      'compact-feed-category',
    ) as HTMLInputElement;
    expect(categoryInput).toBeTruthy();
    expect(env.document.getElementById('compact-feed-use-proxy')).toBeNull();
    expect(env.container.textContent).not.toContain('PROXY_BASE_URL');

    setInputValue(categoryInput, 'Engineering');
    flushSync();
    expect(advancedToggle.textContent).toContain('Configured');

    // Collapse Advanced options before triggering 401 auth challenge
    advancedToggle.click();
    flushSync();
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(advancedToggle.textContent).toContain('Configured');

    setInputValue(urlInput, 'https://compact.example.com/feed.xml');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    const submitBtn = env.document.getElementById(
      'compact-feed-submit',
    ) as HTMLButtonElement;
    submitBtn.focus();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    // 401 error auto-expands Advanced options + Authentication & headers and focuses username
    await vi.waitFor(() => {
      flushSync();
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
      const usernameInput = env.document.getElementById(
        'compact-feed-auth-username',
      ) as HTMLInputElement | null;
      expect(usernameInput).toBeTruthy();
      expect(env.document.activeElement).toBe(usernameInput);
    });

    // Configure an invalid CSS selector, collapse Advanced options, preview, then submit
    const extractionToggle = env.document.getElementById(
      'compact-feed-extraction-toggle',
    ) as HTMLButtonElement;
    extractionToggle.click();
    flushSync();
    const cssInput = env.document.getElementById(
      'compact-feed-css-selector',
    ) as HTMLInputElement;
    setInputValue(cssInput, 'article [broken');
    flushSync();

    extractionToggle.click();
    advancedToggle.click();
    flushSync();
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');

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

    // Confirm triggers 400 css_selector error -> auto-expands Advanced options + Full-text extraction and focuses css selector
    submitBtn.focus();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
      const reopenedCssInput = env.document.getElementById(
        'compact-feed-css-selector',
      ) as HTMLInputElement | null;
      expect(reopenedCssInput).toBeTruthy();
      expect(reopenedCssInput?.getAttribute('aria-invalid')).toBe('true');
      expect(env.document.activeElement).toBe(reopenedCssInput);
    });
  });

  it('hides configuration fields, Advanced options, Add another checkbox, and disabled submit button for single already-subscribed candidate', async () => {
    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'already-sub-feed',
        compact: true,
        allowAddAnother: true,
        initialPreviewUrl: 'https://subscribed.example.com/feed.xml',
        initialPreviewCandidates: [
          makePreviewCandidate({
            url: 'https://subscribed.example.com/feed.xml',
            title: 'Already Subscribed Feed',
            alreadySubscribed: true,
            feedId: 'feed-existing-1',
            enabled: false,
          }),
        ],
      },
    });
    flushSync();

    expect(
      env.document.getElementById('already-sub-feed-advanced-toggle'),
    ).toBeNull();
    expect(env.document.getElementById('already-sub-feed-title')).toBeNull();
    expect(env.document.getElementById('already-sub-feed-category')).toBeNull();
    expect(
      env.document.getElementById('already-sub-feed-add-another'),
    ).toBeNull();
    expect(env.document.getElementById('already-sub-feed-submit')).toBeNull();
    expect(env.container.textContent).not.toContain('Already subscribed');
    expect(env.container.textContent).toContain('Open feed');
    expect(env.container.textContent).toContain('Resume');
    expect(env.container.textContent).toContain('Change URL');
  });

  it('shows a View blogroll trigger when preview discovers a blogrollUrl and opens OpmlImportPreviewModal without auto-subscribing', async () => {
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://author.example',
          sourceType: 'rss',
          blogrollUrl: 'https://author.example/blogroll.opml',
          candidates: [
            makePreviewCandidate({
              url: 'https://author.example/feed.xml',
              title: 'Author Blog',
              blogrollUrl: 'https://author.example/blogroll.opml',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          resolvedUrl: 'https://author.example/blogroll.opml',
          new: [
            {
              status: 'new',
              url: 'https://friend.example/rss.xml',
              displayUrl: 'https://friend.example/rss.xml',
              title: 'Friend Feed',
              category: 'Blogroll',
              duplicateCount: 0,
            },
          ],
          existing: [],
          invalid: [],
          summary: {
            total: 1,
            newCount: 1,
            existingCount: 0,
            invalidCount: 0,
            duplicateCount: 0,
          },
        }),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'blogroll-preview-feed',
        compact: true,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'blogroll-preview-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://author.example');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Blogroll discovered');
      expect(env.container.textContent).toContain('View blogroll');
    });

    const viewBlogrollBtn = Array.from(
      env.container.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('View blogroll'));
    expect(viewBlogrollBtn).toBeDefined();
    viewBlogrollBtn!.click();

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Preview OPML Import');
      expect(env.container.textContent).toContain('Friend Feed');
    });

    // Only /api/feeds/preview and /api/opml/preview were called — never auto-subscribed
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    expect(csrfMocks.fetchWithCsrf.mock.calls[1]?.[0]).toBe(
      '/api/opml/preview',
    );
  });

  it('submits custom_headers on preview and subscribe and marks field invalid on custom_headers error', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    csrfMocks.fetchWithCsrf.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        requests.push({ url, body });
        if (url === '/api/feeds/preview') {
          if (requests.length === 1) {
            return new Response(
              JSON.stringify({
                error:
                  'Cannot combine Basic Auth with a custom Authorization header',
                field: 'custom_headers',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              requestedUrl: 'https://api.example.com/rss.xml',
              sourceType: 'rss',
              candidates: [
                {
                  url: 'https://api.example.com/rss.xml',
                  title: 'API Feed',
                  format: 'rss',
                  alreadySubscribed: false,
                  totalItems: 3,
                  sampleItems: [],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            feed: {
              id: 'feed-custom-1',
              url: 'https://api.example.com/rss.xml',
              title: 'API Feed',
              has_custom_headers: true,
              custom_header_names: ['X-API-Key'],
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'custom-hdr-feed',
        compact: false,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'custom-hdr-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://api.example.com/rss.xml');
    flushSync();

    const authToggle = env.container.querySelector(
      'button[aria-controls="custom-hdr-feed-auth-options"]',
    ) as HTMLButtonElement;
    authToggle.click();
    flushSync();

    const customHeadersEl = env.document.getElementById(
      'custom-hdr-feed-custom-headers',
    ) as HTMLTextAreaElement;
    expect(customHeadersEl).not.toBeNull();
    customHeadersEl.value = 'X-API-Key: demo-key-alpha';
    customHeadersEl.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // First submit returns 400 with field: 'custom_headers'
    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(customHeadersEl.getAttribute('aria-invalid')).toBe('true');
    });
    expect(requests[0].url).toBe('/api/feeds/preview');
    expect(requests[0].body.custom_headers).toBe('X-API-Key: demo-key-alpha');

    // Second submit previews cleanly, third confirms subscription with custom_headers
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('API Feed');
    });
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(requests).toHaveLength(3);
    });
    expect(requests[2].url).toBe('/api/feeds');
    expect(requests[2].body.custom_headers).toBe('X-API-Key: demo-key-alpha');
  });

  it('redirects to login on HTTP 401 when following a discovered blogroll', async () => {
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          candidates: [
            makePreviewCandidate({
              url: 'https://blog.example.com/rss.xml',
              title: 'Blog Example',
              blogrollUrl: 'https://blog.example.com/blogroll.opml',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: 'Unauthorized' }, { status: 401 }),
      );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'blogroll-401',
        compact: false,
      },
    });
    flushSync();

    const urlInput = env.document.getElementById(
      'blogroll-401-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'https://blog.example.com');
    flushSync();

    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.document.getElementById('blogroll-401-follow-blogroll'),
      ).not.toBeNull();
    });

    const followBtn = env.document.getElementById(
      'blogroll-401-follow-blogroll',
    ) as HTMLButtonElement;
    followBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(authMocks.redirectToLoginOnUnauthorized).toHaveBeenCalledTimes(1);
    });
    await tick();

    const toasts = getToasts();
    expect(toasts.some((t) => t.message === 'Unauthorized')).toBe(false);
  });

  it('supports podcast search mode, subscribed actions, preview handoff, and switching back to URL entry', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

    csrfMocks.fetchWithCsrf.mockImplementation(
      (url: string, init?: { body?: string; method?: string }) => {
        const parsedBody = init?.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
        requests.push({ url, body: parsedBody });

        if (url === '/api/feeds/podcast-search') {
          if (parsedBody.query === 'Obscure Show') {
            return Promise.resolve(
              Response.json({ query: 'Obscure Show', results: [] }),
            );
          }
          if (parsedBody.query === 'Broken Search') {
            return Promise.resolve(
              Response.json(
                { error: 'Apple Podcasts search failed with HTTP error 503' },
                { status: 502 },
              ),
            );
          }
          return Promise.resolve(
            Response.json({
              query: 'Tech Cast',
              results: [
                {
                  title: 'Subscribed Cast',
                  author: 'Host One',
                  genre: 'Technology',
                  artworkUrl: 'https://is1-ssl.mzstatic.com/image/sub.jpg',
                  feedUrl: 'https://feeds.example.com/subscribed.xml',
                  alreadySubscribed: true,
                  feedId: 'feed-sub-1',
                  enabled: false,
                  pollSuspendedReason: null,
                },
                {
                  title: 'New Tech Cast',
                  author: 'Host Two',
                  genre: 'Business',
                  artworkUrl: 'https://is1-ssl.mzstatic.com/image/new.jpg',
                  feedUrl: 'https://feeds.example.com/new-tech.xml',
                  alreadySubscribed: false,
                },
              ],
            }),
          );
        }

        if (url === '/api/feeds/feed-sub-1') {
          return Promise.resolve(Response.json({ id: 'feed-sub-1' }));
        }

        if (url === '/api/feeds/preview') {
          return Promise.resolve(
            Response.json({
              requestedUrl: 'https://feeds.example.com/new-tech.xml',
              sourceType: 'rss',
              candidates: [
                makePreviewCandidate({
                  url: 'https://feeds.example.com/new-tech.xml',
                  title: 'New Tech Cast',
                  description: 'Weekly tech deep dives.',
                }),
              ],
            }),
          );
        }

        return Promise.resolve(Response.json({}, { status: 404 }));
      },
    );

    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: {
        idPrefix: 'podcast-form',
      },
    });
    flushSync();

    const podcastToggle = env.document.getElementById(
      'podcast-form-podcast-search-toggle',
    ) as HTMLButtonElement;
    expect(podcastToggle).not.toBeNull();
    expect(podcastToggle.getAttribute('aria-pressed')).toBe('false');

    // Toggle into podcast search mode
    podcastToggle.click();
    await tick();
    flushSync();

    expect(podcastToggle.getAttribute('aria-pressed')).toBe('true');
    const searchInput = env.document.getElementById(
      'podcast-form-podcast-query',
    ) as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    expect(env.document.getElementById('podcast-form-url')).toBeNull();

    // Search for matching podcasts
    setInputValue(searchInput, 'Tech Cast');
    flushSync();
    const form = env.container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Podcast results (2)');
    });

    expect(requests[0]).toEqual({
      url: '/api/feeds/podcast-search',
      body: { query: 'Tech Cast' },
    });
    expect(env.container.textContent).toContain('Subscribed Cast');
    expect(env.container.textContent).toContain('New Tech Cast');
    expect(
      env.container.querySelector('a[href="/feeds/feed-sub-1"]'),
    ).not.toBeNull();

    // Resume the paused subscribed show directly from search results
    const resumeBtn = Array.from(env.container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Resume',
    );
    expect(resumeBtn).toBeTruthy();
    resumeBtn?.click();
    await vi.waitFor(() => {
      flushSync();
      expect(requests.some((r) => r.url === '/api/feeds/feed-sub-1')).toBe(
        true,
      );
    });

    // Click "Preview feed" on the unsubscribed result -> loads standard feed preview
    const previewBtn = Array.from(
      env.container.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Preview feed');
    expect(previewBtn).toBeTruthy();
    previewBtn?.click();

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.document.getElementById('podcast-form-preview-heading'),
      ).not.toBeNull();
    });

    expect(
      requests.some(
        (r) =>
          r.url === '/api/feeds/preview' &&
          r.body.url === 'https://feeds.example.com/new-tech.xml',
      ),
    ).toBe(true);
    expect(env.container.textContent).toContain('Weekly tech deep dives.');

    // Click "Back to search" -> returns to podcast search results
    const backBtn = env.document.getElementById(
      'podcast-form-change-url',
    ) as HTMLButtonElement;
    expect(backBtn.textContent?.trim()).toBe('Back to search');
    backBtn.click();
    await tick();
    flushSync();
    expect(
      env.document.getElementById('podcast-form-podcast-query'),
    ).not.toBeNull();

    // Empty search result shows clear inline message and URL fallback button
    const searchInputAgain = env.document.getElementById(
      'podcast-form-podcast-query',
    ) as HTMLInputElement;
    setInputValue(searchInputAgain, 'Obscure Show');
    flushSync();
    expect(env.container.textContent).not.toContain('New Tech Cast');
    expect(env.container.textContent).not.toContain('Subscribed Cast');
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain(
        'No podcasts found for "Obscure Show"',
      );
    });

    // Upstream failure shows inline error and URL fallback button
    setInputValue(searchInputAgain, 'Broken Search');
    flushSync();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain(
        'Apple Podcasts search failed with HTTP error 503',
      );
    });

    const fallbackBtn = env.document.getElementById(
      'podcast-form-podcast-error-url-fallback',
    ) as HTMLButtonElement;
    expect(fallbackBtn).not.toBeNull();
    fallbackBtn.click();
    await tick();
    flushSync();

    expect(env.document.getElementById('podcast-form-url')).not.toBeNull();
    expect(
      env.document
        .getElementById('podcast-form-podcast-search-toggle')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('does not send credentials typed for another site to a podcast search result', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];
    csrfMocks.fetchWithCsrf.mockImplementation(
      (url: string, init?: { body?: string }) => {
        if (url === '/api/feeds/podcast-search') {
          return Promise.resolve(
            Response.json({
              query: 'Cast',
              results: [
                {
                  title: 'Directory Cast',
                  author: '',
                  genre: '',
                  artworkUrl: '',
                  feedUrl: 'https://feeds.example.com/cast.xml',
                  alreadySubscribed: false,
                },
              ],
            }),
          );
        }
        previewBodies.push(JSON.parse(init?.body ?? '{}'));
        return Promise.resolve(
          Response.json({ error: 'nope' }, { status: 502 }),
        );
      },
    );
    mounted = mount(FeedSubscriptionForm, {
      target: env.container,
      props: { idPrefix: 'leak' },
    });
    flushSync();

    env.container
      .querySelector<HTMLButtonElement>(
        'button[aria-controls="leak-auth-options"]',
      )
      ?.click();
    flushSync();
    for (const [field, value] of [
      ['auth-username', 'member'],
      ['auth-password', 'member-secret'],
      ['cookie-header', 'sid=tok123'],
    ]) {
      setInputValue(
        env.document.getElementById(`leak-${field}`) as HTMLInputElement,
        value,
      );
    }
    flushSync();

    env.document.getElementById('leak-podcast-search-toggle')?.click();
    await tick();
    flushSync();
    setInputValue(
      env.document.getElementById('leak-podcast-query') as HTMLInputElement,
      'Cast',
    );
    flushSync();
    env.container
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Podcast results (1)');
    });
    Array.from(env.container.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Preview feed')
      ?.click();
    await vi.waitFor(() => expect(previewBodies).toHaveLength(1));

    expect(previewBodies[0]).toEqual({
      url: 'https://feeds.example.com/cast.xml',
    });
  });
});
