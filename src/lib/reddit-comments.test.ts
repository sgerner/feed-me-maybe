import { describe, expect, it } from 'vitest';
import {
  REDDIT_HOSTS,
  decodeRedditCommentEntities,
  ensureHttpsWww,
  isRedditUrl,
  normalizeRedditCommentsUrl,
  parseRedditCommentsResponse,
} from './reddit-comments';
import { formatContent } from './utils/format';

describe('reddit-comments', () => {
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
});
