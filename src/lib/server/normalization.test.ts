import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  coerceText,
  normalizeTextArray,
  parseJsonTextArray,
  stripHtml,
} from './normalization';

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

  it('recurses through arrays, $ label maps, and xml2js child arrays while ignoring unknown scalars and non-label $ attributes', () => {
    expect(
      coerceText([
        '  Lead  ',
        ['Middle', { _: 'Tail' }],
        { $: { 'xml:lang': 'en' } },
      ]),
    ).toBe('Lead Middle Tail');

    expect(
      normalizeTextArray([
        { $: { term: 'AtomTerm', scheme: 'https://example.com' } },
        { $: { name: 'NamedTag' } },
        { $: { label: 'LabeledTag' } },
        { $: { value: 'ValuedTag' } },
      ]),
    ).toEqual(['AtomTerm', 'NamedTag', 'LabeledTag', 'ValuedTag']);

    expect(
      coerceText({
        $: { 'xml:lang': 'en' },
        div: [{ p: [{ _: 'Nested ', strong: ['markup'] }, 'second line'] }],
      }),
    ).toBe('Nested markup second line');

    expect(coerceText({ $: { 'xml:lang': 'en' } })).toBe('');
    expect(coerceText({ $: { isPermaLink: 'false' } })).toBe('');
    expect(coerceText({ x: 'ignored', count: 42 })).toBe('');
  });

  it('decodes entity-encoded scripts and tags before stripping markup', async () => {
    const { stripHtml } = await import('./normalization');
    expect(
      stripHtml(
        '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x&gt;Hello &amp;amp; Co.',
      ),
    ).toBe('Hello & Co.');
    expect(stripHtml('&lt;img src="https://example.com/a.png"&gt;')).toBe('');
  });

  it('preserves double-entity decoding, valid HTML behavior, and literal angle brackets', () => {
    expect(
      stripHtml(
        '&lt;p&gt;Use &amp;lt;T&amp;gt; &amp;amp; &amp;#x26; &amp;ldquo;quotes&amp;rdquo;&lt;/p&gt;',
      ),
    ).toBe('Use <T> & & “quotes”');
    expect(
      stripHtml(
        'İstanbul <SCRIPT type="module">const fake = "</script-widget>";</SCRIPT><STYLE media="screen">body > p { color: red; }</STYLE><!-- hidden <script> --><style-scope>Merhaba</style-scope>',
      ),
    ).toBe('İstanbul Merhaba');
    expect(stripHtml('Alpha<!-->Beta<!--->Gamma')).toBe('Alpha Beta Gamma');
    expect(stripHtml('When a < b && c > d, keep trailing words')).toBe(
      'When a < b && c > d, keep trailing words',
    );
    expect(stripHtml('Price <10 dollars and trailing <')).toBe(
      'Price <10 dollars and trailing <',
    );
  });

  it('consumes unclosed comments, script blocks, style blocks, and tags at end of input', () => {
    expect(stripHtml('Visible <!-- unclosed comment with trailing text')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;!-- unclosed entity comment')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible <script>alert("unclosed")')).toBe('Visible');
    expect(stripHtml('Visible &lt;script&gt;alert("unclosed")')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible <style>.hidden { display: none;')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;style&gt;.hidden { display: none;')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible <div class="unclosed" data-x="1"')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;div class="unclosed"')).toBe('Visible');
    expect(stripHtml('Visible </section')).toBe('Visible');
  });

  it('scales linearly from 3000 to 12000 unclosed entity-encoded openers', () => {
    const marker = 'feed-summary-marker';
    const smallBody = `${marker} ${'&lt;!--'.repeat(3000)}`;
    const largeBody = `${marker} ${'&lt;!--'.repeat(12000)}`;

    // Warm up JIT before timing comparisons.
    expect(stripHtml(smallBody)).toBe(marker);
    expect(stripHtml(largeBody)).toBe(marker);

    const singleStart = performance.now();
    expect(stripHtml(largeBody)).toBe(marker);
    const largeMs = performance.now() - singleStart;
    expect(largeMs).toBeLessThan(800);

    const measureMedianBatchMs = (input: string): number => {
      const samples: number[] = [];
      for (let trial = 0; trial < 5; trial++) {
        const start = performance.now();
        for (let i = 0; i < 8; i++) {
          if (stripHtml(input) !== marker) {
            throw new Error('Unexpected stripHtml output');
          }
        }
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return samples[2];
    };

    const netSmall = Math.max(measureMedianBatchMs(smallBody), 0.5);
    const netLarge = measureMedianBatchMs(largeBody);
    expect(netLarge / netSmall).toBeLessThan(8.0);

    for (const token of [
      '&lt;script&gt;',
      '&lt;style&gt;',
      '&lt;div a=1 ',
      '&lt;div title=&quot;',
      '<div title="',
    ]) {
      const payload = `${marker} ${token.repeat(12000)}`;
      const start = performance.now();
      expect(stripHtml(payload)).toBe(marker);
      expect(performance.now() - start).toBeLessThan(800);
    }
  });

  it('strips tags whose quoted attributes contain > across elements, script/style openers, and entity-encoded markup', () => {
    expect(
      stripHtml(
        '<span title="a > b">Alpha</span> <img alt=\'1 > 0\' src="x" /> <script data-expr="x > y">alert(1)</script><style media="(width > 600px)">body > p { color: red; }</style>Beta',
      ),
    ).toBe('Alpha Beta');
    expect(
      stripHtml('&lt;span title=&quot;a &gt; b&quot;&gt;Gamma&lt;/span&gt;'),
    ).toBe('Gamma');
  });

  it('preserves escaped code literals inside raw HTML and truncates summaries without broken entities or lone surrogates', async () => {
    const { truncateSummary } = await import('./normalization');
    expect(
      stripHtml(
        '<p>Use <code>Vec&lt;String&gt;</code> and <code>&lt;Button /&gt;</code> when <code>a &lt; b &amp;&amp; c &gt; d</code>.</p>',
      ),
    ).toBe('Use Vec<String> and <Button /> when a < b && c > d .');
    expect(stripHtml('<script src="/bundle.js" />Keep trailing prose')).toBe(
      'Keep trailing prose',
    );
    expect(
      stripHtml(
        truncateSummary(
          '<p>Use <code>Vec&lt;String&gt;</code> and <code>&lt;Button /&gt;</code>.</p>',
        ),
      ),
    ).toBe('Use Vec<String> and <Button /> .');

    const truncatedEntity = truncateSummary('<p>Alpha &amp; Beta</p>', 9);
    expect(truncatedEntity).toBe('Alpha');
    expect(truncatedEntity).not.toMatch(/&[^;]*$/);

    const truncatedSurrogate = truncateSummary('Hello 🦀 world', 7);
    expect(truncatedSurrogate).toBe('Hello');
  });
});
