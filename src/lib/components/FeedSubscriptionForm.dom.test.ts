import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

import FeedSubscriptionForm from './FeedSubscriptionForm.svelte';

describe('FeedSubscriptionForm DOM behavior', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    csrfMocks.fetchWithCsrf.mockReset();
    env = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
  });

  it('renders a schemeless-friendly text URL input and aborts an active request on unmount', async () => {
    const busyStates: boolean[] = [];
    let capturedSignal: AbortSignal | undefined;
    let capturedTimeoutMs: number | undefined;

    csrfMocks.fetchWithCsrf.mockImplementation(
      (_url: string, init?: { signal?: AbortSignal; timeoutMs?: number }) => {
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

    expect(busyStates).toEqual([true]);
    expect(capturedTimeoutMs).toBe(30_000);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    await unmount(mounted);
    mounted = null;

    expect(capturedSignal?.aborted).toBe(true);
    expect(busyStates).toEqual([true, false]);
  });

  it('disables alreadySubscribed candidate radios, renders candidate descriptions, and selects the first unsubscribed stream', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        candidates: [
          {
            url: 'https://blog.example.com/posts.xml',
            title: 'Main Posts',
            type: 'rss',
            format: 'rss',
            description: 'Longform essays and engineering deep dives',
            alreadySubscribed: true,
          },
          {
            url: 'https://blog.example.com/notes.atom',
            title: 'Short Notes',
            type: 'atom',
            format: 'atom',
            description: 'Daily links and release notes',
            alreadySubscribed: false,
          },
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
        env.container.querySelectorAll('input[type="radio"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    const radios = Array.from(
      env.container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    expect(radios[0].disabled).toBe(true);
    expect(radios[0].checked).toBe(false);
    expect(radios[1].disabled).toBe(false);
    expect(radios[1].checked).toBe(true);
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
    expect(submitBtn.textContent?.trim()).toBe('Subscribe');
  });

  it('clears selectedCandidateUrl, disables Subscribe, shows a notice, and focuses Change URL when all candidates are alreadySubscribed', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        candidates: [
          {
            url: 'https://blog.example.com/posts.xml',
            title: 'Main Posts',
            type: 'rss',
            alreadySubscribed: true,
          },
          {
            url: 'https://blog.example.com/notes.atom',
            title: 'Short Notes',
            type: 'atom',
            alreadySubscribed: true,
          },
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
        env.container.querySelectorAll('input[type="radio"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    const radios = Array.from(
      env.container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    expect(radios.every((radio) => radio.disabled && !radio.checked)).toBe(
      true,
    );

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
});
