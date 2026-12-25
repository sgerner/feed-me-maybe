import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import InboxPage from './inbox/+page.svelte';
import RootPage from './+page.svelte';

vi.mock('$app/state', () => ({
  page: { url: new URL('http://localhost/'), data: {}, state: {}, params: {} },
}));

const data = {
  articles: [
    {
      id: 'a1',
      url: 'https://example.com/a1',
      title: 'Server rendered story',
    },
  ],
  category: '',
  initialHasMore: false,
  nextCursor: null,
  page: 1,
  totalPages: 1,
  totalArticles: 1,
  snapshotAt: 1,
  snapshotRevision: 1,
};

describe('stream page server rendering', () => {
  it.each([
    ['/', RootPage],
    ['/inbox', InboxPage],
  ])('includes the loaded stories in %s', (_path, Page) => {
    const { body } = render(Page as typeof RootPage, { props: { data } });

    expect(body).toContain('Server rendered story');
  });
});
