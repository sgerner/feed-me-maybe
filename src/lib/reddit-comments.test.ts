import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REDDIT_HOSTS,
  decodeRedditCommentEntities,
  ensureHttpsWww,
  isRedditUrl,
  normalizeRedditCommentsUrl,
  parseRedditCommentsPayload,
  parseRedditCommentsResponse,
} from './reddit-comments';
import { formatContent } from './utils/format';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '151.101.1.140', family: 4 }]),
  },
}));

describe('reddit-comments', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('decodes HTML entities in comment bodies so blockquotes and inline code render without double-escaping', () => {
    const payload = [
      { kind: 'Listing', data: { children: [] } },
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't1',
              data: {
                id: 'c1',
                author: 'alice',
                body: '&gt; Quoted line\n\nUse `Array&lt;T&gt;` &amp; &quot;enjoy&quot; &#39;now&#39;.',
                score: 42,
                created_utc: 1700000000,
                replies: '',
              },
            },
          ],
        },
      },
    ];

    const comments = parseRedditCommentsResponse(payload);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe(
      '> Quoted line\n\nUse `Array<T>` & "enjoy" \'now\'.',
    );

    const rendered = formatContent(comments[0]?.body);
    expect(rendered).toContain('<blockquote>');
    expect(rendered).toContain('<code>Array&lt;T&gt;</code>');
    expect(rendered).not.toContain('&amp;lt;');
  });

  it('decodes entities in a single pass without double-unescaping &amp;lt;', () => {
    expect(decodeRedditCommentEntities('&amp;lt;tag&amp;gt;')).toBe(
      '&lt;tag&gt;',
    );
  });

  it('fast-paths plain strings without & and decodes decimal, hex, and named entities accurately', () => {
    const plain =
      'Plain markdown comment with **bold**, `code`, and no entities.';
    expect(decodeRedditCommentEntities('')).toBe('');

    const origReplace = String.prototype.replace;
    let replaceInvocations = 0;
    String.prototype.replace = function (...args: unknown[]) {
      replaceInvocations += 1;
      return origReplace.apply(
        this,
        args as unknown as Parameters<typeof origReplace>,
      );
    };
    try {
      expect(decodeRedditCommentEntities(plain)).toBe(plain);
      expect(replaceInvocations).toBe(0);

      expect(
        decodeRedditCommentEntities(
          'A&#x2F;B &#47; &#65; &#x1F680; &nbsp;&apos;ok&apos; &unknown;',
        ),
      ).toBe("A/B / A 🚀  'ok' &unknown;");
      expect(replaceInvocations).toBe(1);
    } finally {
      String.prototype.replace = origReplace;
    }
  });

  it('accepts known Reddit hosts and rejects lookalike or malformed URLs', () => {
    for (const host of REDDIT_HOSTS) {
      expect(isRedditUrl(`https://${host}/r/sveltejs/comments/abc/post/`)).toBe(
        true,
      );
    }
    expect(isRedditUrl('https://OLD.REDDIT.COM/r/sveltejs')).toBe(true);
    expect(isRedditUrl('https://notreddit.com/r/sveltejs')).toBe(false);
    expect(isRedditUrl('https://reddit.com.evil.example/r/sveltejs')).toBe(
      false,
    );
    expect(isRedditUrl('https://sub.www.reddit.com/r/sveltejs')).toBe(false);
    expect(
      isRedditUrl(
        'https://example.com/comments?url=https://www.reddit.com/r/a',
      ),
    ).toBe(false);
    expect(isRedditUrl('reddit.com/r/sveltejs')).toBe(false);
    expect(isRedditUrl('https://www.reddit.com:99999/r/sveltejs')).toBe(false);
  });

  it('normalizes comments URLs via ensureHttpsWww while clearing ports and hashes and keeping host checks separate', () => {
    expect(
      normalizeRedditCommentsUrl(
        'http://old.reddit.com:8080/r/sveltejs/comments/abc123/topic/?sort=top#c1',
      ),
    ).toBe(
      'https://www.reddit.com/r/sveltejs/comments/abc123/topic.json?sort=top',
    );
    expect(
      normalizeRedditCommentsUrl(
        'https://sh.reddit.com/r/sveltejs/comments/abc123/topic.json#frag',
      ),
    ).toBe('https://www.reddit.com/r/sveltejs/comments/abc123/topic.json');
    expect(
      ensureHttpsWww('http://m.reddit.com:8443/r/test?limit=10#top').href,
    ).toBe('https://www.reddit.com/r/test?limit=10');

    // Does not throw on non-Reddit hosts so isRedditUrl stays an independent host check
    expect(
      normalizeRedditCommentsUrl(
        'https://notreddit.com:8443/r/test/comments/1/a/#x',
      ),
    ).toBe('https://www.reddit.com/r/test/comments/1/a.json');
  });

  it('extracts isSubmitter, comment permalinks, nested and top-level more counts, and continueThread placeholders', () => {
    const payload = [
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't3',
              data: {
                id: 'post1',
                permalink: '/r/rust/comments/post1/thread_title/',
              },
            },
          ],
        },
      },
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't1',
              data: {
                id: 'c_op',
                author: 'op_user',
                is_submitter: true,
                permalink: '/r/rust/comments/post1/thread_title/c_op/',
                body: 'Author note here.',
                score: 88,
                created_utc: 1700000100,
                replies: {
                  kind: 'Listing',
                  data: {
                    children: [
                      {
                        kind: 't1',
                        data: {
                          id: 'c_reply',
                          author: 'reader',
                          is_submitter: false,
                          body: 'Deep reply',
                          score: 12,
                          created_utc: 1700000200,
                          replies: {
                            kind: 'Listing',
                            data: {
                              children: [
                                {
                                  kind: 'more',
                                  data: { id: '_', count: 0, children: [] },
                                },
                              ],
                            },
                          },
                        },
                      },
                      {
                        kind: 'more',
                        data: {
                          id: 'm1',
                          count: 5,
                          children: ['a', 'b', 'c', 'd', 'e'],
                        },
                      },
                    ],
                  },
                },
              },
            },
            {
              kind: 'more',
              data: {
                id: 'm_top',
                count: 14,
                children: ['x', 'y'],
              },
            },
          ],
        },
      },
    ];

    const parsed = parseRedditCommentsPayload(payload);
    expect(parsed.threadUrl).toBe(
      'https://www.reddit.com/r/rust/comments/post1/thread_title/',
    );
    expect(parsed.moreCount).toBe(14);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0]).toMatchObject({
      id: 'c_op',
      author: 'op_user',
      isSubmitter: true,
      permalink:
        'https://www.reddit.com/r/rust/comments/post1/thread_title/c_op/',
      moreCount: 5,
    });
    expect(parsed.comments[0]?.replies[0]).toMatchObject({
      id: 'c_reply',
      isSubmitter: false,
      permalink:
        'https://www.reddit.com/r/rust/comments/post1/thread_title/c_reply/',
      continueThread: true,
    });
  });

  it('normalizes sort query parameters on Reddit comment JSON URLs', () => {
    expect(
      normalizeRedditCommentsUrl(
        'https://old.reddit.com/r/rust/comments/post1/thread_title/',
        'top',
      ),
    ).toBe(
      'https://www.reddit.com/r/rust/comments/post1/thread_title.json?sort=top',
    );
    expect(
      normalizeRedditCommentsUrl(
        'https://www.reddit.com/r/rust/comments/post1/thread_title.json',
        'best',
      ),
    ).toBe(
      'https://www.reddit.com/r/rust/comments/post1/thread_title.json?sort=confidence',
    );
    expect(() =>
      normalizeRedditCommentsUrl(
        'https://www.reddit.com/r/rust/comments/post1/thread_title/',
        'invalid-sort',
      ),
    ).toThrow(/Invalid Reddit comment sort/);
  });

  it('passes validated sort parameter through POST /api/reddit/comments and rejects invalid sorts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            kind: 'Listing',
            data: {
              children: [
                {
                  kind: 't3',
                  data: { permalink: '/r/rust/comments/post1/thread_title/' },
                },
              ],
            },
          },
          {
            kind: 'Listing',
            data: {
              children: [
                {
                  kind: 'more',
                  data: { id: 'm1', count: 3, children: ['a', 'b', 'c'] },
                },
              ],
            },
          },
        ]),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { POST } = await import('../routes/api/reddit/comments/+server');

    const badRes = await POST({
      locals: { sessionId: 'sess' },
      request: new Request('http://localhost/api/reddit/comments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/rust/comments/post1/thread_title/',
          sort: 'bogus',
        }),
      }),
    } as never);
    expect(badRes.status).toBe(400);

    const okRes = await POST({
      locals: { sessionId: 'sess' },
      request: new Request('http://localhost/api/reddit/comments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/rust/comments/post1/thread_title/',
          sort: 'qa',
        }),
      }),
    } as never);
    expect(okRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://www.reddit.com/r/rust/comments/post1/thread_title.json?sort=qa',
      expect.any(Object),
    );
    await expect(okRes.json()).resolves.toEqual({
      comments: [],
      moreCount: 3,
      threadUrl: 'https://www.reddit.com/r/rust/comments/post1/thread_title/',
    });
  });
});
