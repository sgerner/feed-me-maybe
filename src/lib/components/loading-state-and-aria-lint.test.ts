import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import LoadingState from './LoadingState.svelte';

describe('LoadingState component', () => {
  it('renders polite status with sr-only text when announce is true', () => {
    const { body } = render(LoadingState, {
      props: {
        label: 'Loading AI settings',
        announce: true,
        class: 'glass-card mt-4 h-64 animate-pulse p-5',
      },
    });

    expect(body).toContain('role="status"');
    expect(body).toContain('aria-live="polite"');
    expect(body).toContain('aria-busy="true"');
    expect(body).toContain('class="glass-card mt-4 h-64 animate-pulse p-5"');
    expect(body).toContain('<span class="sr-only">Loading AI settings</span>');
    expect(body).not.toContain('aria-hidden="true"');
  });

  it('sets aria-live="off" and wraps optional children in aria-hidden="true" when announce is false', () => {
    const children = createRawSnippet(() => ({
      render: () => '<div class="spinner-placeholder">Spinner</div>',
    }));

    const { body } = render(LoadingState, {
      props: {
        label: 'Loading recovery list',
        announce: false,
        class: 'glass-card p-8',
        contentClass: 'space-y-6',
        children,
      },
    });

    expect(body).toContain('role="status"');
    expect(body).toContain('aria-live="off"');
    expect(body).toContain('aria-busy="true"');
    expect(body).toContain(
      '<span class="sr-only">Loading recovery list</span>',
    );
    expect(body).toContain('<div class="space-y-6" aria-hidden="true">');
    expect(body).toContain('<div class="spinner-placeholder">Spinner</div>');
  });
});

describe('ESLint guardrail against unroled aria-label and aria-labelledby', () => {
  const eslint = new ESLint({ cwd: process.cwd() });

  async function lintSvelteSnippet(
    source: string,
    filePath = 'src/routes/example/+page.svelte',
  ) {
    const [result] = await eslint.lintText(source, { filePath });
    return result.messages.filter(
      (msg) => msg.ruleId === 'no-restricted-syntax',
    );
  }

  it.each([
    ['div', 'aria-label="Loading AI settings"'],
    ['span', 'aria-label="Status badge"'],
    ['pre', 'aria-label="Webhook payload example"'],
    ['p', 'aria-labelledby="summary-heading"'],
    ['code', 'aria-label="Inline snippet"'],
    ['div', 'role="generic" aria-label="Generic wrapper"'],
    ['div', 'role="presentation" aria-labelledby="heading-id"'],
    ['div', 'role="none" aria-label="Decorative box"'],
    ['div', 'role="" aria-label="Empty role"'],
  ])('rejects <%s %s> outside /search', async (tag, attrs) => {
    const messages = await lintSvelteSnippet(
      `<${tag} ${attrs}>Text</${tag}>\n`,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toContain('aria-label or aria-labelledby');
  });

  it('allows roled containers, semantic landmarks, and parent divs wrapping labelled buttons', async () => {
    const validMarkup = `<script lang="ts">
  const label = 'Sort items';
</script>

<section aria-labelledby="section-heading">
  <h3 id="section-heading">Section</h3>
  <div role="group" aria-label={label}>
    <button type="button" aria-label="Trigger action">Run</button>
  </div>
  <div class="wrapper">
    <button type="button" aria-label="Nested button">Click</button>
  </div>
  <pre role="region" aria-labelledby="section-heading" tabindex="0"><code>{}</code></pre>
</section>
`;
    const messages = await lintSvelteSnippet(validMarkup);
    expect(messages).toHaveLength(0);
  });

  it('temporarily ignores unroled aria-label inside src/routes/search/+page.svelte', async () => {
    const messages = await lintSvelteSnippet(
      '<div aria-label="Matching feeds">Sources</div>\n',
      'src/routes/search/+page.svelte',
    );
    expect(messages).toHaveLength(0);
  });

  it('scopes src/lib/utils/focus-trap.ts as a browser module allowing document and blocking Node globals', async () => {
    const [fileResult] = await eslint.lintFiles([
      'src/lib/utils/focus-trap.ts',
    ]);
    expect(fileResult.messages).toHaveLength(0);

    const [nodeViolation] = await eslint.lintText(
      'export const env = process.env.NODE_ENV;\n',
      { filePath: 'src/lib/utils/focus-trap.ts' },
    );
    expect(
      nodeViolation.messages.some(
        (msg) =>
          msg.ruleId === 'no-restricted-globals' &&
          msg.message.includes("'process'"),
      ),
    ).toBe(true);
  });
});
