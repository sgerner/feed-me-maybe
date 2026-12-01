import { describe, expect, it } from 'vitest';
import {
  decodeRedditCommentEntities,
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

  it('fast-paths plain strings without & and decodes decimal, hex, and named entities accurately', () => {
    const plain =
      'Plain markdown comment with **bold**, `code`, and no entities.';
    const replaceSpy = { called: false };
    const plainProxy = new Proxy(
      { value: plain },
      {
        get(target, prop) {
          if (prop === 'value') return target.value;
          return Reflect.get(target, prop);
        },
      },
    );
    expect(decodeRedditCommentEntities('')).toBe('');
    expect(decodeRedditCommentEntities(plainProxy.value)).toBe(plain);
    expect(replaceSpy.called).toBe(false);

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
});
