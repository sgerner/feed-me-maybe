import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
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
  it('includes the loaded stories in /', () => {
    const { body } = render(RootPage, { props: { data } });

    expect(body).toContain('Server rendered story');
  });
});
