import js from '@eslint/js';
import tsPlugin from 'typescript-eslint';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';

const UNROLED_ARIA_LABEL_SELECTOR = [
  'SvelteElement[kind="html"]:matches([name.name="div"], [name.name="span"], [name.name="pre"], [name.name="p"], [name.name="code"])',
  ' > SvelteStartTag:has(SvelteAttribute:matches([key.name="aria-label"], [key.name="aria-labelledby"]))',
  ':not(:has(SvelteAttribute[key.name="role"]:not(:matches([value.length=0], [value.0.value="generic"], [value.0.value="none"], [value.0.value="presentation"], [value.0.expression.value=""], [value.0.expression.value="generic"], [value.0.expression.value="none"], [value.0.expression.value="presentation"]))))',
].join('');

export default [
  { ignores: ['build/', '.svelte-kit/', 'dist/', '.opencode/'] },
  js.configs.recommended,
  ...tsPlugin.configs.recommended,
  ...svelte.configs.recommended,
  {
    files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parserOptions: {
        extraFileExtensions: ['.svelte'],
        parser: tsPlugin.parser,
      },
    },
    rules: {
      'no-undef': 'off',
      'no-restricted-syntax': [
        'error',
        {
          selector: UNROLED_ARIA_LABEL_SELECTOR,
          message:
            'Do not place aria-label or aria-labelledby on unroled generic or text containers (<div>, <span>, <pre>, <p>, <code>). Use a semantic element or add a valid ARIA role.',
        },
      ],
    },
  },
  {
    // Temporary exclusion while a separate /search accessibility task owns src/routes/search/+page.svelte.
    files: ['src/routes/search/+page.svelte'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];
