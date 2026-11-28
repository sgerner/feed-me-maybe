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

  it('strips raw comments, scripts, styles, and tags before decoding HTML entities once', async () => {
    const { stripHtml } = await import('./normalization');
    expect(
      stripHtml(
        '<script>alert(1)</script><style>.x{color:red}</style><img src=x><p>Use <code>Vec&lt;String&gt;</code> &amp; <code>&lt;Button /&gt;</code> when <code>a &lt; b &amp;&amp; c &gt; d</code></p>',
      ),
    ).toBe('Use Vec<String> & <Button /> when a < b && c > d');
    expect(
      stripHtml(
        '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x&gt;Hello &amp;amp; Co.',
      ),
    ).toBe('<script>alert(1)</script><img src=x>Hello &amp; Co.');
    expect(stripHtml('&lt;img src="https://example.com/a.png"&gt;')).toBe(
      '<img src="https://example.com/a.png">',
    );
    expect(
      stripHtml(
        '<!--<script>-->Keep commented script prose<!--</script>--><script>dropMe()</script>',
      ),
    ).toBe('Keep commented script prose');
    expect(
      stripHtml(
        '<script src="/bundle.js"><p>Later prose after unclosed script</p><iframe src="https://example.com"><p>More prose</p>',
      ),
    ).toBe('Later prose after unclosed script More prose');
  });

  it('escapes plain-text summaries and drops incomplete trailing entities within 500 chars', async () => {
    const { truncateSummary } = await import('./normalization');
    expect(
      truncateSummary(
        '<p>Compare <code>Vec&lt;String&gt;</code> &amp; <code>a &lt; b &gt; c</code></p>',
      ),
    ).toBe('Compare Vec&lt;String&gt; &amp; a &lt; b &gt; c');

    const cutInsideAmp = `<p>${'x'.repeat(497)}&amp;tail</p>`;
    const truncatedAmp = truncateSummary(cutInsideAmp);
    expect(truncatedAmp).toBe('x'.repeat(497));
    expect(truncatedAmp.length).toBeLessThanOrEqual(500);

    const cutAfterSpaceBeforeLt = `<p>${'x'.repeat(496)} &lt;T&gt;</p>`;
    const truncatedLt = truncateSummary(cutAfterSpaceBeforeLt);
    expect(truncatedLt).toBe('x'.repeat(496));
    expect(truncatedLt.length).toBeLessThanOrEqual(500);

    const exactBoundaryLt = `<p>${'x'.repeat(496)}&lt;T&gt;</p>`;
    expect(truncateSummary(exactBoundaryLt)).toBe(`${'x'.repeat(496)}&lt;`);
  });
});
