import { describe, expect, it } from 'vitest';
import { normalizeTextArray, parseJsonTextArray } from './normalization';

describe('provider value normalization', () => {
  it('extracts labels from RSS object-shaped values without leaking object strings', () => {
    expect(
      normalizeTextArray([
        { _: 'Politics', $: { domain: 'www.nytimes.com' } },
        { term: 'Technology' },
        { _: 'Politics' },
        { $: { domain: 'missing-label' } },
      ]),
    ).toEqual(['Politics', 'Technology']);
  });

  it('normalizes JSON arrays and drops unusable objects', () => {
    expect(
      parseJsonTextArray(
        '[{"name":"AI"},{"label":"Research"},{"value":"AI"},{"x":"ignored"}]',
      ),
    ).toEqual(['AI', 'Research']);
  });

  it('strips literal tags, quote-aware attributes, scripts, styles, and comments before decoding entities once', async () => {
    const { stripHtml } = await import('./normalization');
    expect(
      stripHtml(
        '<script data-expr="a > b">alert("bad")</script><style media="(width > 600px)">.a > .b { color: red; }</style><!-- hidden <p>comment</p> --><div title="x > y">Hello &amp; Co.</div>',
      ),
    ).toBe('Hello & Co.');
    expect(
      stripHtml(
        '<p>Use <code>Vec&lt;String&gt;</code> and <code>Result&lt;T, Error&gt;</code> when <code>a &lt; b &amp;&amp; c &gt; d</code></p>',
      ),
    ).toBe('Use Vec<String> and Result<T, Error> when a < b && c > d');
    expect(
      stripHtml(
        '<p>First <code>&lt;script&gt;init()&lt;/script&gt;</code> keeps middle prose intact before <code>&lt;script src="app.js"&gt;&lt;/script&gt;</code> and <code>&lt;!-- note --&gt;</code></p>',
      ),
    ).toBe(
      'First <script>init()</script> keeps middle prose intact before <script src="app.js"></script> and <!-- note -->',
    );
    expect(
      stripHtml(
        '<p>Numeric &#60;T&#62; and &#x3c;div&#x3e; &amp;lt;raw&amp;gt;</p>',
      ),
    ).toBe('Numeric <T> and <div> &lt;raw&gt;');
  });
});
