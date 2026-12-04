import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  coerceText,
  normalizeTextArray,
  parseJsonTextArray,
  stripHtml,
  truncateSummary,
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

  it('strips raw markup first and decodes escaped code tokens once as visible text', () => {
    expect(
      stripHtml(
        '<script>alert(1)</script><img src=x><p>Hello <code>Vec&lt;String&gt;</code> &amp; <code>&lt;Button /&gt;</code></p>',
      ),
    ).toBe('Hello Vec<String> & <Button />');
    expect(
      stripHtml(
        '<script data-expr="a > b">alert("bad")</script><style media="(width > 600px)">.a > .b { color: red; }</style><!-- hidden <p>comment</p> --><div title="x > y">Hello &amp; Co.</div>',
      ),
    ).toBe('Hello & Co.');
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
    expect(stripHtml('<img src="https://example.com/a.png">')).toBe('');
    expect(
      stripHtml(
        '<p>Keep &amp;amp; literal once: &lt;T&gt; &amp; &#x26; &ldquo;quotes&rdquo;</p>',
      ),
    ).toBe('Keep &amp; literal once: <T> & & “quotes”');
  });

  it('preserves valid HTML stripping behavior and literal angle brackets', () => {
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

  it('consumes unclosed raw comments, script blocks, style blocks, and tags while keeping escaped text', () => {
    expect(stripHtml('Visible <!-- unclosed comment with trailing text')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;!-- escaped comment text')).toBe(
      'Visible <!-- escaped comment text',
    );
    expect(stripHtml('Visible <script>alert("unclosed")')).toBe('Visible');
    expect(stripHtml('Visible &lt;script&gt;escaped()')).toBe(
      'Visible <script>escaped()',
    );
    expect(stripHtml('Visible <style>.hidden { display: none;')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible <div class="unclosed" data-x="1"')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible </section')).toBe('Visible');
    expect(
      stripHtml(
        'Before <script src="/bundle.js" async /> middle prose <style href="/theme.css" /> after',
      ),
    ).toBe('Before middle prose after');
  });

  it('truncates summaries safely without splitting escaped entities or surrogate pairs', () => {
    expect(
      truncateSummary(
        '<p>Rust uses <code>Vec&lt;String&gt;</code> &amp; <code>&lt;Button /&gt;</code></p>',
      ),
    ).toBe('Rust uses Vec&lt;String&gt; &amp; &lt;Button /&gt;');

    const longProse = `Intro with <code>Result&lt;T, Error&gt;</code> and <code>&lt;script&gt;init()&lt;/script&gt;</code> ${'word '.repeat(120)}`;
    const capped = truncateSummary(`<p>${longProse}</p>`);
    expect(capped).toContain('Result&lt;T, Error&gt;');
    expect(capped).toContain('&lt;script&gt;init()&lt;/script&gt;');
    expect(capped.length).toBeLessThanOrEqual(500);
    expect(capped).not.toMatch(/&[^;]*$/);
    expect(capped).not.toContain('<p>');

    const nearBoundary = `${'a'.repeat(497)}&lt;tag&gt;`;
    const truncated = truncateSummary(nearBoundary, 500);
    expect(truncated.length).toBeLessThanOrEqual(500);
    expect(truncated).toBe('a'.repeat(497));
    expect(truncated.endsWith('&lt')).toBe(false);

    const exactBoundaryLt = `<p>${'x'.repeat(496)}&lt;T&gt;</p>`;
    expect(truncateSummary(exactBoundaryLt)).toBe(`${'x'.repeat(496)}&lt;`);
  });

  it('scales linearly from 3000 to 12000 unclosed raw comment openers', () => {
    const marker = 'feed-summary-marker';
    const smallBody = `${marker} ${'<!--'.repeat(3000)}`;
    const largeBody = `${marker} ${'<!--'.repeat(12000)}`;

    // Warm up JIT before timing comparisons.
    expect(stripHtml(smallBody)).toBe(marker);
    expect(stripHtml(largeBody)).toBe(marker);

    const singleStart = performance.now();
    expect(stripHtml(largeBody)).toBe(marker);
    const largeMs = performance.now() - singleStart;
    expect(largeMs).toBeLessThan(800);

    const measureMedianBatchMs = (input: string): number => {
      const samples: number[] = [];
      for (let trial = 0; trial < 7; trial++) {
        const start = performance.now();
        for (let i = 0; i < 256; i++) {
          if (stripHtml(input) !== marker) {
            throw new Error('Unexpected stripHtml output');
          }
        }
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return samples[3];
    };

    const netSmall = Math.max(measureMedianBatchMs(smallBody), 10.0);
    const netLarge = measureMedianBatchMs(largeBody);
    expect(netLarge / netSmall).toBeLessThan(8.0);

    for (const token of [
      '<script>',
      '<style>',
      '<div a=1 ',
      '<div title="unclosed ',
    ]) {
      const payload = `${marker} ${token.repeat(12000)}`;
      const start = performance.now();
      expect(stripHtml(payload)).toBe(marker);
      expect(performance.now() - start).toBeLessThan(800);
    }

    const escapedStart = performance.now();
    expect(stripHtml(`${marker} ${'&lt;!--'.repeat(12000)}`)).toBe(
      `${marker} ${'<!--'.repeat(12000)}`,
    );
    expect(performance.now() - escapedStart).toBeLessThan(800);
  });
});
