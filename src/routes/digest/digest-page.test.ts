import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import PaginationControl from '#lib/components/PaginationControl.svelte';

describe('PaginationControl summary prop', () => {
  it('omits summary paragraph when empty and renders story counts with aria-disabled focus support when provided', () => {
    const withoutSummary = render(PaginationControl, {
      props: {
        label: 'Load more',
        onActivate: () => undefined,
      },
    });
    expect(withoutSummary.body).not.toContain('<p');
    expect(withoutSummary.body).toContain('aria-disabled="false"');

    const withSummary = render(PaginationControl, {
      props: {
        summary: 'Showing 60 of 130 stories',
        label: 'Show 60 more',
        disabled: true,
        onActivate: () => undefined,
      },
    });
    expect(withSummary.body).toContain('Showing 60 of 130 stories');
    expect(withSummary.body).toContain('Show 60 more');
    expect(withSummary.body).toContain('aria-disabled="true"');
    expect(withSummary.body).not.toContain(' disabled');
  });
});
