import js from '@eslint/js';
import tsPlugin from 'typescript-eslint';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';

const NODE_ONLY_GLOBALS = [
  'Buffer',
  'process',
  'global',
  '__dirname',
  '__filename',
  'module',
  'require',
  'exports',
  'setImmediate',
  'clearImmediate',
];

const DOM_ONLY_GLOBALS = [
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'location',
  'history',
  'alert',
  'confirm',
  'prompt',
];

const WORKER_STORAGE_GLOBALS = ['indexedDB', 'caches', 'self'];

const NON_BROWSER_STORAGE_OVERRIDES = {
  localStorage: 'off',
  sessionStorage: 'off',
  Storage: 'off',
};

const UNROLED_ARIA_LABEL_SELECTOR = [
  'SvelteElement[kind="html"]:matches([name.name="div"], [name.name="span"], [name.name="pre"], [name.name="p"], [name.name="code"])',
  ' > SvelteStartTag:has(SvelteAttribute:matches([key.name="aria-label"], [key.name="aria-labelledby"]))',
  ':not(:has(SvelteAttribute[key.name="role"]:not(:matches([value.length=0], [value.0.value="generic"], [value.0.value="none"], [value.0.value="presentation"], [value.0.expression.value=""], [value.0.expression.value="generic"], [value.0.expression.value="none"], [value.0.expression.value="presentation"]))))',
].join('');

export default [
  {
    ignores: [
      'build/',
      '.svelte-kit/',
      'dist/',
      '.wrangler/',
      '.opencode/',
      '.venv/',
      'data/',
      'drizzle/',
    ],
  },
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
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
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
      'svelte/no-at-debug-tags': 'error',
      'svelte/no-inspect': 'error',
    },
  },
  // Shared modules (isomorphic across runtimes unless overridden below)
  {
    files: ['src/**/*.ts', 'src/**/*.js'],
    languageOptions: {
      globals: {
        ...globals['shared-node-browser'],
        ...NON_BROWSER_STORAGE_OVERRIDES,
      },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        ...DOM_ONLY_GLOBALS,
        ...WORKER_STORAGE_GLOBALS,
        ...NODE_ONLY_GLOBALS,
      ],
    },
  },
  // Browser modules and Svelte components
  {
    files: [
      '**/*.svelte',
      '**/*.svelte.ts',
      '**/*.svelte.js',
      'static/**/*.js',
      'src/lib/client/**/*.ts',
      'src/lib/client/**/*.js',
      'src/lib/components/**/*.ts',
      'src/lib/components/**/*.js',
      'src/lib/stores/**/*.ts',
      'src/lib/stores/**/*.js',
      'src/lib/feeds.ts',
      'src/lib/utils/disclosure-menu.ts',
      'src/lib/utils/focus.ts',
      'src/lib/utils/focus-trap.ts',
      'src/lib/utils/keyboard-shortcuts.ts',
      'src/lib/utils/reader-tts.ts',
      'src/lib/utils/search-highlights.ts',
      'src/lib/offline/sync.ts',
      'src/lib/offline/index.ts',
      'src/routes/**/+page.ts',
      'src/routes/**/+page.js',
      'src/routes/**/+layout.ts',
      'src/routes/**/+layout.js',
    ],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-restricted-globals': ['error', ...NODE_ONLY_GLOBALS],
    },
  },
  // Server, Node CLI scripts, and build/ORM config files
  {
    files: [
      'src/hooks.server.ts',
      'src/hooks.server.js',
      'src/env.ts',
      'src/lib/server/**/*.ts',
      'src/lib/server/**/*.js',
      'src/routes/**/*.server.ts',
      'src/routes/**/*.server.js',
      'src/routes/**/+server.ts',
      'src/routes/**/+server.js',
      'scripts/**/*.ts',
      'scripts/**/*.js',
      'scripts/**/*.mjs',
      '*.config.ts',
      '*.config.js',
      '*.config.mjs',
      '*.config.cjs',
    ],
    languageOptions: {
      globals: {
        ...globals.node,
        ...NON_BROWSER_STORAGE_OVERRIDES,
      },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        ...DOM_ONLY_GLOBALS,
        ...WORKER_STORAGE_GLOBALS,
      ],
    },
  },
  // Cloudflare Worker and worker-safe offline modules
  {
    files: [
      'reddit-proxy/**/*.js',
      'reddit-proxy/**/*.ts',
      'src/lib/offline/db.ts',
      'src/lib/offline/outbox.ts',
      'src/lib/offline/state.ts',
      'src/lib/offline/store.ts',
      'src/lib/offline/types.ts',
    ],
    languageOptions: {
      globals: {
        ...globals.worker,
        ...NON_BROWSER_STORAGE_OVERRIDES,
      },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        ...DOM_ONLY_GLOBALS,
        ...NODE_ONLY_GLOBALS,
      ],
    },
  },
  // Service Worker
  {
    files: ['src/sw.ts'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
        ...NON_BROWSER_STORAGE_OVERRIDES,
      },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        ...DOM_ONLY_GLOBALS,
        ...NODE_ONLY_GLOBALS,
      ],
    },
  },
  // Vitest unit test suites (Node runner with stubbed DOM/worker globals)
  {
    files: ['**/*.test.ts', '**/*.test.js', '**/*.spec.ts', '**/*.spec.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'no-restricted-globals': 'off',
    },
  },
];
