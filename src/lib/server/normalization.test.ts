import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  coerceText,
  normalizeTextArray,
  parseJsonTextArray,
  stripHtml,
  stripHtmlPrefix,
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

  it('strips raw comments, scripts, styles, and tags (including > inside quoted attributes) before decoding HTML entities once', async () => {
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
        '<script src="/bundle.js" /><style href="/theme.css" /><p>Later prose after self-closing tags</p><iframe src="https://example.com"><p>More prose</p>',
      ),
    ).toBe('Later prose after self-closing tags More prose');
    expect(
      stripHtml(
        '<span title="a > b">Alpha</span> <img alt=\'1 > 0\' src="x" /> <script data-expr="x > y">alert(1)</script><style media="(width > 600px)">body > p { color: red; }</style>Beta',
      ),
    ).toBe('Alpha Beta');
  });

  it('escapes plain-text summaries and drops incomplete trailing entities or lone surrogates within maxLength', async () => {
    const { truncateSummary } = await import('./normalization');
    expect(
      truncateSummary(
        '<p>Compare <code>Vec&lt;String&gt;</code> &amp; <code>a &lt; b &gt; c</code></p>',
      ),
    ).toBe('Compare Vec&lt;String&gt; &amp; a &lt; b &gt; c');
    expect(
      stripHtml(
        truncateSummary(
          '<p>Use <code>Vec&lt;String&gt;</code> and <code>&lt;Button /&gt;</code>.</p>',
        ),
      ),
    ).toBe('Use Vec<String> and <Button /> .');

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

    const truncatedEntity = truncateSummary('<p>Alpha &amp; Beta</p>', 9);
    expect(truncatedEntity).toBe('Alpha');
    expect(truncatedEntity).not.toMatch(/&[^;]*$/);

    const truncatedSurrogate = truncateSummary('Hello 🦀 world', 7);
    expect(truncatedSurrogate).toBe('Hello');
  });

  it('preserves single-pass entity decoding, valid HTML behavior, and literal angle brackets', () => {
    expect(
      stripHtml('<p>Use &lt;T&gt; &amp; &#x26; &ldquo;quotes&rdquo;</p>'),
    ).toBe('Use <T> & & “quotes”');
    expect(
      stripHtml(
        '&lt;p&gt;Use &amp;lt;T&amp;gt; &amp;amp; &amp;#x26; &amp;ldquo;quotes&amp;rdquo;&lt;/p&gt;',
      ),
    ).toBe('<p>Use &lt;T&gt; &amp; &#x26; &ldquo;quotes&rdquo;</p>');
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

  it('consumes unclosed comments, script blocks, style blocks, and tags at end of input while keeping entity-encoded text', () => {
    expect(stripHtml('Visible <!-- unclosed comment with trailing text')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;!-- unclosed entity comment')).toBe(
      'Visible <!-- unclosed entity comment',
    );
    expect(stripHtml('Visible <script>alert("unclosed")')).toBe('Visible');
    expect(stripHtml('Visible &lt;script&gt;alert("unclosed")')).toBe(
      'Visible <script>alert("unclosed")',
    );
    expect(stripHtml('Visible <style>.hidden { display: none;')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;style&gt;.hidden { display: none;')).toBe(
      'Visible <style>.hidden { display: none;',
    );
    expect(stripHtml('Visible <div class="unclosed" data-x="1"')).toBe(
      'Visible',
    );
    expect(stripHtml('Visible &lt;div class="unclosed"')).toBe(
      'Visible <div class="unclosed"',
    );
    expect(stripHtml('Visible </section')).toBe('Visible');
  });

  it('scales linearly from 3000 to 12000 unclosed openers', () => {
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
      for (let trial = 0; trial < 5; trial++) {
        const start = performance.now();
        for (let i = 0; i < 200; i++) {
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
      '<script>',
      '<style>',
      '<div a=1 ',
      '<script a=1 ',
      '<div title="',
    ]) {
      const payload = `${marker} ${token.repeat(12000)}`;
      const start = performance.now();
      expect(stripHtml(payload)).toBe(marker);
      expect(performance.now() - start).toBeLessThan(800);
    }

    const entityPayload = `${marker} ${'&lt;!--'.repeat(12000)}`;
    const entityStart = performance.now();
    expect(stripHtml(entityPayload)).toBe(`${marker} ${'<!--'.repeat(12000)}`);
    expect(performance.now() - entityStart).toBeLessThan(800);
  });

  it('stripHtmlPrefix matches stripHtml prefixes across entity boundaries, scripts, styles, comments, and surrogate pairs while stopping early on large HTML', async () => {
    const {
      normalizeArticleAnalysisText,
      normalizeArticlePromptInput,
      normalizeArticleRankingInput,
    } = await import('#lib/server/ai/prompts.ts');

    expect(stripHtmlPrefix('Hello world', 0)).toBe('');
    expect(stripHtmlPrefix('Hello world', -5)).toBe('');

    const samples = [
      '<p>Alpha &ldquo;Beta&rdquo; &amp; &#x1F980; &#8212; Gamma &amp;lt;Delta&amp;gt;</p>',
      '   <!-- lead comment --> <script>const x = "a > b";</script><style>.c{display:none}</style> <div>First\n\tsecond   third &nbsp; fourth</div>',
      'Price <10 &amp; >5 with 🦀🚀 emojis and &unknownentity; plus &#x26; end',
      '<span>İstanbul &amp; Москва</span><!-- unclosed tail',
      'Alpha<!-->Beta<!--->Gamma',
      '<script src="/bundle.js" /><style href="/theme.css" /><p>After self-closing</p>',
      '<span title="a > b">Alpha</span> <img alt=\'1 > 0\' src="x" /> <script data-expr="x > y">alert(1)</script><style media="(width > 600px)">body > p { color: red; }</style>Beta',
      'Visible <div class="unclosed" data-x="1"',
      'Visible </section',
      'Visible <script>alert("unclosed")',
      'Visible <style>.hidden { display: none;',
      'Trailing literal <',
    ];

    for (const sample of samples) {
      const full = stripHtml(sample);
      for (let limit = 1; limit <= full.length + 5; limit += 1) {
        expect(stripHtmlPrefix(sample, limit)).toBe(full.slice(0, limit));
      }
    }

    // Complete entity decoding when maxChars lands right on the decoded entity character(s)
    expect(stripHtmlPrefix('abcd&ldquo;efgh', 5)).toBe('abcd“');
    expect(stripHtmlPrefix('abcd&#x1F980;efgh', 6)).toBe('abcd🦀');

    // Stops past limit without scanning a 31 KB HTML tail
    const prefixProse = `<p>${'w'.repeat(1600)}</p>`;
    const hugeTail = `<p>${'&ldquo;tail&rdquo; '.repeat(2500)}</p>`;
    expect(stripHtmlPrefix(prefixProse + hugeTail, 1600)).toBe(
      'w'.repeat(1600),
    );

    // Preserves summary === content deduplication below and above MAX_CONTENT_CHARS (1,600)
    const identicalShort = `<p>${'a'.repeat(500)} &amp; Co.</p>`;
    expect(
      normalizeArticleAnalysisText({
        title: 'Title',
        summary: identicalShort,
        content: `<div>${'a'.repeat(500)} &amp; Co.</div>`,
      }).summary,
    ).toBe('');
    expect(
      normalizeArticlePromptInput({
        title: 'Title',
        summary: identicalShort,
        content: `<div>${'a'.repeat(500)} &amp; Co.</div>`,
      }).summary,
    ).toBe('');

    const shared2k = 'b'.repeat(1_700);
    const divergingLongSummary = `<p>${shared2k} summary-only-tail</p>`;
    const divergingLongContent = `<div>${shared2k} content-only-tail</div>`;
    expect(
      normalizeArticleAnalysisText({
        title: 'Long Story',
        summary: divergingLongSummary,
        content: divergingLongContent,
      }).summary,
    ).toBe(`${'b'.repeat(519)}…`);
    expect(
      normalizeArticleAnalysisText({
        title: 'Long Story',
        summary: `<p>${shared2k} same-tail</p>`,
        content: `<div>${shared2k} same-tail</div>`,
      }).summary,
    ).toBe('');
    expect(
      normalizeArticleRankingInput({
        title: '<b>Ranked</b>',
        author: '<span>Alice &amp; Bob</span>',
        categories: ['<span>Rust &amp; Go</span>'],
        summary: '<p>Lead summary</p>',
        content: `<article>${'c'.repeat(5_000)}</article>`,
      }),
    ).toEqual({
      title: 'ranked',
      author: 'Alice & Bob',
      categories: 'Rust & Go',
      summary: 'Lead summary',
      contentExcerpt: 'c'.repeat(2_200),
    });
  });
});
