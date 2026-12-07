import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import FeedSubscriptionForm from './FeedSubscriptionForm.svelte';

describe('SpinnerButton and FeedSubscriptionForm SSR aria-disabled contract', () => {
  it('keeps default primary button classes for FeedSubscriptionForm SSR output and omits native disabled', () => {
    const { body: subBody } = render(FeedSubscriptionForm, {
      props: {
        submitLabel: 'Add feed',
        submittingLabel: 'Adding feed...',
      },
    });
    const { document: subDoc } = parseHTML(
      `<!doctype html><html><body>${subBody}</body></html>`,
    );
    const submitBtn = subDoc.querySelector('button[type="submit"]');
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.hasAttribute('disabled')).toBe(false);
    expect(submitBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(submitBtn?.getAttribute('aria-busy')).toBe('false');
    expect(submitBtn?.className).toContain('btn');
    expect(submitBtn?.className).toContain('preset-filled-primary-500');
    expect(submitBtn?.className).toContain('min-h-11');
    expect(submitBtn?.className).toContain('w-full');
  });
});
