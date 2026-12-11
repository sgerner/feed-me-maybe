import { builtinModules, createRequire } from 'node:module';
import js from '@eslint/js';
import tsPlugin from 'typescript-eslint';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';

const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve('eslint/package.json'));
/**
 * @type {{
 *   name: string;
 *   version: string;
 *   latestEcmaVersion: number;
 *   parse: (
 *     code: string,
 *     options?: {
 *       ecmaVersion?: number | 'latest';
 *       sourceType?: 'script' | 'module' | 'commonjs';
 *     },
 *   ) => unknown;
 * }}
 */
const espree = eslintRequire('espree');

const tsParseForESLint =
  /** @type {(text: string, options?: unknown) => unknown} */ (
    tsPlugin.parser.parseForESLint
  );

const classicScriptParser = {
  meta: {
    name: espree.name,
    version: espree.version,
  },
  /**
   * @param {string} text
   * @param {{ ecmaVersion?: number | 'latest' } | null} [options]
   */
  parseForESLint(text, options) {
    espree.parse(text, {
      ecmaVersion:
        typeof options?.ecmaVersion === 'number' ||
        options?.ecmaVersion === 'latest'
          ? options.ecmaVersion
          : espree.latestEcmaVersion,
      sourceType: 'script',
    });
    return tsParseForESLint(text, options);
  },
};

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

const NODE_BUILTIN_PATHS = Array.from(
  new Set(
    builtinModules.flatMap((name) =>
      name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`],
    ),
  ),
);

const SERVER_PACKAGE_PATHS = [
  '@mozilla/readability',
  '@sveltejs/adapter-node',
  '@sveltejs/kit',
  '@sveltejs/kit/env',
  '@sveltejs/kit/hooks',
  '@sveltejs/kit/node',
  '@sveltejs/kit/vite',
  'better-sqlite3',
  'drizzle-kit',
  'drizzle-orm',
  'linkedom',
  'rss-parser',
  'undici',
];

const SVELTE_PACKAGE_PATHS = [
  'svelte',
  'svelte/animate',
  'svelte/attachments',
  'svelte/compiler',
  'svelte/easing',
  'svelte/elements',
  'svelte/events',
  'svelte/legacy',
  'svelte/motion',
  'svelte/reactivity',
  'svelte/reactivity/window',
  'svelte/server',
  'svelte/store',
  'svelte/transition',
];

const BROWSER_FORBIDDEN_SVELTE_PATHS = ['svelte/compiler', 'svelte/server'];

const ALL_SVELTEKIT_APP_PATHS = [
  '$app/env',
  '$app/env/private',
  '$app/env/public',
  '$app/environment',
  '$app/forms',
  '$app/navigation',
  '$app/paths',
  '$app/server',
  '$app/state',
  '$app/stores',
  '$service-worker',
];

const SERVER_ONLY_SVELTEKIT_PATHS = [
  '$app/env/private',
  '$app/server',
  '$env/dynamic/private',
  '$env/static/private',
  '$service-worker',
];

const BROWSER_ONLY_SVELTEKIT_PATHS = [
  '$app/forms',
  '$app/navigation',
  '$app/state',
  '$app/stores',
  '$service-worker',
];

const NODE_PROTOCOL_REGEX = '^node:';

const SERVER_PACKAGE_SUBPATH_REGEX =
  '^(?:@mozilla/readability|@sveltejs/adapter-node|@sveltejs/kit|better-sqlite3|drizzle-kit|drizzle-orm|linkedom|rss-parser|undici)(?:$|/)';

const SVELTE_PACKAGE_REGEX = '^svelte(?:$|/)';

const ALL_SVELTEKIT_VIRTUAL_REGEX =
  '^(?:\\$app|\\$env|\\$service-worker)(?:$|/)';

const SERVER_ONLY_SVELTEKIT_REGEX =
  '^(?:\\$app/(?:env/private|server)|\\$env/(?:dynamic|static)/private|\\$service-worker)(?:$|/)';

const BROWSER_ONLY_SVELTEKIT_REGEX =
  '^(?:\\$app/(?:forms|navigation|state|stores)|\\$service-worker)(?:$|/)';

const ALL_VITE_PWA_REGEX = '^@vite-pwa/(?:sveltekit|workbox-swkit)(?:$|/)';
const VITE_PWA_SVELTEKIT_REGEX = '^@vite-pwa/sveltekit(?:$|/)';
const WORKBOX_SWKIT_REGEX = '^@vite-pwa/workbox-swkit(?:$|/)';

const SERVER_MODULE_REGEX =
  '^(?:#lib/server|(?:\\.\\.?/)+(?:src/)?(?:lib/)?server)(?:$|/)|(?:^|/)(?:hooks\\.server|\\+(?:page|layout)\\.server|\\+server)(?:\\.[tj]s)?$|^(?:\\.\\.?/)+(?:src/)?env(?:\\.[tj]s)?$|^(?:\\.\\.?/)+scripts(?:$|/)|^scripts/';

const BROWSER_MODULE_REGEX =
  '\\.svelte(?:\\.[tj]s)?$|^(?:#lib|(?:\\.\\.?/)+(?:src/)?lib)/(?:client|components|stores)(?:$|/)|^(?:\\.\\./)+(?:client|components|stores)(?:$|/)|^(?:#lib|(?:\\.\\.?/)+(?:src/)?lib)/feeds(?:\\.[tj]s)?$|^(?:\\.\\./)+feeds(?:\\.[tj]s)?$|(?:^|/)(?:article-card-ui|disclosure-menu|focus|focus-trap|keyboard-shortcuts|quick-jump|reader-tts|sidebar-state)(?:\\.[tj]s)?$|^(?:#lib|(?:\\.\\.?/)+(?:src/)?lib)/offline(?:/(?:sync|index)(?:\\.[tj]s)?|/?$)|^(?:\\.\\./)+offline(?:/(?:sync|index)(?:\\.[tj]s)?|/?$)|(?:^|/)\\+(?:page|layout)(?:\\.[tj]s)?$|^(?:\\.\\.?/)+static/|^static/';

const SHARED_LOCAL_BROWSER_REGEX =
  '^\\./(?:client|components|stores)(?:$|/)|^\\./feeds(?:\\.[tj]s)?$';

const ALL_OFFLINE_MODULE_REGEX =
  '^(?:#lib|(?:\\.\\.?/)+(?:src/)?lib)/offline(?:$|/)|^(?:\\.\\.?/)+offline(?:$|/)';

const SERVER_RESTRICTED_OFFLINE_REGEX =
  '^(?:#lib|(?:\\.\\.?/)+(?:src/)?lib)/offline(?:/(?!types(?:\\.[tj]s)?$).*)?$|^(?:\\.\\.?/)+offline(?:/(?!types(?:\\.[tj]s)?$).*)?$';

const SERVER_OFFLINE_TYPES_REGEX =
  '^(?:#lib|(?:\\.\\.?/)+(?:src/)?lib)/offline/types(?:\\.[tj]s)?$|^(?:\\.\\.?/)+offline/types(?:\\.[tj]s)?$';

const SERVICE_WORKER_ENTRY_REGEX =
  '^(?:\\.\\.?/)+(?:src/)?sw(?:\\.[tj]s)?$|^src/sw(?:\\.[tj]s)?$';

const CLOUDFLARE_WORKER_REGEX =
  '^(?:\\.\\.?/)+reddit-proxy(?:$|/)|^reddit-proxy(?:$|/)';

const TEST_HARNESS_REGEX =
  '^(?:(?:#lib|\\$lib)/|(?:\\.\\.?/)+(?:src/)?(?:lib/)?|src/lib/)test-utils(?:$|/)|^(?:\\.\\.?/)+(?:src/)?test-setup(?:\\.[tj]s)?$|^src/test-setup(?:\\.[tj]s)?$';

const ROOT_CONFIG_REGEX =
  '^(?:\\.\\.?/)+[^/]+\\.config(?:\\.[cm]?[tj]s)?$|^[^/]+\\.config(?:\\.[cm]?[tj]s)?$';

/** @param {readonly string[]} names */
const withTypeImportsAllowed = (names) =>
  names.map((name) => ({ name, allowTypeImports: true }));

/** @param {readonly string[]} restrictedGlobals */
const withGlobalObjectChecks = (restrictedGlobals) => ({
  globals: [...restrictedGlobals],
  checkGlobalObject: true,
  globalObjects: ['global'],
});

/** @param {string} value */
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** @param {string} pattern */
const toEsqueryRegexLiteral = (pattern) => pattern.replaceAll('/', '\\u002f');

/**
 * @typedef {{ selector: string; message: string }} RestrictedSyntaxRule
 */

/**
 * @param {{
 *   paths?: readonly string[];
 *   regexes?: readonly string[];
 *   extraRules?: readonly RestrictedSyntaxRule[];
 * }} options
 * @returns {RestrictedSyntaxRule[]}
 */
const createRestrictedImportSyntaxRules = ({
  paths = [],
  regexes = [],
  extraRules = [],
}) => {
  const combinedRegex =
    regexes.length > 0
      ? new RegExp(regexes.map((branch) => `(?:${branch})`).join('|'))
      : null;
  const uncoveredPaths = combinedRegex
    ? paths.filter((name) => !combinedRegex.test(name))
    : paths;
  const branches = [
    ...(uncoveredPaths.length > 0
      ? [`^(?:${uncoveredPaths.map(escapeRegExp).join('|')})$`]
      : []),
    ...regexes,
  ];
  return [
    ...extraRules,
    {
      selector:
        'ImportExpression:not([source.type="Literal"][source.value=type(string)])',
      message:
        'Dynamic import() specifiers must be static string literals so runtime boundaries can be verified.',
    },
    ...(branches.length > 0
      ? [
          {
            selector: `ImportExpression[source.type="Literal"][source.value=/${toEsqueryRegexLiteral(branches.map((branch) => `(?:${branch})`).join('|'))}/]`,
            message:
              'Dynamic import() of this module is restricted in this runtime boundary.',
          },
        ]
      : []),
  ];
};

const UNROLED_ARIA_LABEL_SELECTOR = [
  'SvelteElement[kind="html"]:matches([name.name="div"], [name.name="span"], [name.name="pre"], [name.name="p"], [name.name="code"])',
  ' > SvelteStartTag:has(SvelteAttribute:matches([key.name="aria-label"], [key.name="aria-labelledby"]))',
  ':not(:has(SvelteAttribute[key.name="role"]:not(:matches([value.length=0], [value.0.value="generic"], [value.0.value="none"], [value.0.value="presentation"], [value.0.expression.value=""], [value.0.expression.value="generic"], [value.0.expression.value="none"], [value.0.expression.value="presentation"]))))',
].join('');

const UNROLED_ARIA_LABEL_RULE = {
  selector: UNROLED_ARIA_LABEL_SELECTOR,
  message:
    'Do not place aria-label or aria-labelledby on unroled generic or text containers (<div>, <span>, <pre>, <p>, <code>). Use a semantic element or add a valid ARIA role.',
};

const SHARED_RESTRICTED_PATHS = [
  ...NODE_BUILTIN_PATHS,
  ...SERVER_PACKAGE_PATHS,
  ...SVELTE_PACKAGE_PATHS,
  ...ALL_SVELTEKIT_APP_PATHS,
];

const SHARED_RESTRICTED_REGEXES = [
  NODE_PROTOCOL_REGEX,
  SERVER_PACKAGE_SUBPATH_REGEX,
  SVELTE_PACKAGE_REGEX,
  ALL_SVELTEKIT_VIRTUAL_REGEX,
  ALL_VITE_PWA_REGEX,
  SERVER_MODULE_REGEX,
  BROWSER_MODULE_REGEX,
  SHARED_LOCAL_BROWSER_REGEX,
  ALL_OFFLINE_MODULE_REGEX,
  SERVICE_WORKER_ENTRY_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

const SHARED_OFFLINE_RESTRICTED_REGEXES = [
  NODE_PROTOCOL_REGEX,
  SERVER_PACKAGE_SUBPATH_REGEX,
  SVELTE_PACKAGE_REGEX,
  ALL_SVELTEKIT_VIRTUAL_REGEX,
  ALL_VITE_PWA_REGEX,
  SERVER_MODULE_REGEX,
  BROWSER_MODULE_REGEX,
  ALL_OFFLINE_MODULE_REGEX,
  '^\\./(?:data-envelope|db|index|outbox|state|store|sync|types)(?:\\.[tj]s)?$|^\\./?$',
  SERVICE_WORKER_ENTRY_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

const BROWSER_RESTRICTED_PATHS = [
  ...NODE_BUILTIN_PATHS,
  ...SERVER_PACKAGE_PATHS,
  ...BROWSER_FORBIDDEN_SVELTE_PATHS,
  ...SERVER_ONLY_SVELTEKIT_PATHS,
];

const BROWSER_RESTRICTED_REGEXES = [
  NODE_PROTOCOL_REGEX,
  SERVER_PACKAGE_SUBPATH_REGEX,
  SERVER_ONLY_SVELTEKIT_REGEX,
  ALL_VITE_PWA_REGEX,
  SERVER_MODULE_REGEX,
  SERVICE_WORKER_ENTRY_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

const SERVER_RESTRICTED_PATHS = [
  ...SVELTE_PACKAGE_PATHS,
  ...BROWSER_ONLY_SVELTEKIT_PATHS,
];

const SERVER_RESTRICTED_REGEXES = [
  SVELTE_PACKAGE_REGEX,
  BROWSER_ONLY_SVELTEKIT_REGEX,
  ALL_VITE_PWA_REGEX,
  BROWSER_MODULE_REGEX,
  SERVER_RESTRICTED_OFFLINE_REGEX,
  SERVICE_WORKER_ENTRY_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

const CONFIG_RESTRICTED_PATHS = [...ALL_SVELTEKIT_APP_PATHS];

const CONFIG_RESTRICTED_REGEXES = [
  ALL_SVELTEKIT_VIRTUAL_REGEX,
  WORKBOX_SWKIT_REGEX,
  BROWSER_MODULE_REGEX,
  ALL_OFFLINE_MODULE_REGEX,
  SERVICE_WORKER_ENTRY_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
];

const WORKER_OFFLINE_RESTRICTED_REGEXES = [
  NODE_PROTOCOL_REGEX,
  SERVER_PACKAGE_SUBPATH_REGEX,
  SVELTE_PACKAGE_REGEX,
  ALL_SVELTEKIT_VIRTUAL_REGEX,
  ALL_VITE_PWA_REGEX,
  SERVER_MODULE_REGEX,
  BROWSER_MODULE_REGEX,
  '^\\./(?:sync|index)(?:\\.[tj]s)?$|^\\./?$',
  SERVICE_WORKER_ENTRY_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

const CLOUDFLARE_WORKER_RESTRICTED_REGEXES = [
  NODE_PROTOCOL_REGEX,
  SERVER_PACKAGE_SUBPATH_REGEX,
  SVELTE_PACKAGE_REGEX,
  ALL_SVELTEKIT_VIRTUAL_REGEX,
  ALL_VITE_PWA_REGEX,
  SERVER_MODULE_REGEX,
  BROWSER_MODULE_REGEX,
  ALL_OFFLINE_MODULE_REGEX,
  SERVICE_WORKER_ENTRY_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

const SERVICE_WORKER_RESTRICTED_REGEXES = [
  NODE_PROTOCOL_REGEX,
  SERVER_PACKAGE_SUBPATH_REGEX,
  SVELTE_PACKAGE_REGEX,
  ALL_SVELTEKIT_VIRTUAL_REGEX,
  VITE_PWA_SVELTEKIT_REGEX,
  SERVER_MODULE_REGEX,
  BROWSER_MODULE_REGEX,
  CLOUDFLARE_WORKER_REGEX,
  TEST_HARNESS_REGEX,
  ROOT_CONFIG_REGEX,
];

export default [
  {
    ignores: [
      'build/',
      '.svelte-kit/',
      '**/dist/',
      '**/.wrangler/',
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
      'no-restricted-syntax': ['error', UNROLED_ARIA_LABEL_RULE],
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
      '@typescript-eslint/no-import-type-side-effects': 'error',
      'svelte/no-at-debug-tags': 'error',
      'svelte/no-inspect': 'error',
      // vite.config.ts fixes the app base to '/', so internal paths need no base resolution.
      'svelte/no-navigation-without-resolve': 'off',
    },
  },
  {
    files: ['**/*.svelte'],
    rules: {
      'no-var': 'error',
      'svelte/prefer-const': 'error',
      'svelte/button-has-type': 'error',
      'svelte/no-target-blank': 'error',
      'svelte/block-lang': ['error', { script: ['ts'] }],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ignores: ['**/*.svelte.js'],
    rules: {
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['**/*.svelte.js'],
    rules: {
      'no-var': 'error',
      'prefer-const': 'off',
      'svelte/prefer-const': 'error',
    },
  },
  // Type-aware promise checks across all four TypeScript runtime projects
  {
    files: ['src/**/*.ts', 'src/**/*.svelte', 'static/**/*.js'],
    ignores: ['src/sw.ts', '**/*.d.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.svelte'],
        disallowAutomaticSingleRunInference: true,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    files: ['src/sw.ts'],
    ignores: ['**/*.d.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.sw.json',
        tsconfigRootDir: import.meta.dirname,
        disallowAutomaticSingleRunInference: true,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    files: [
      'scripts/**/*.ts',
      'scripts/**/*.js',
      'scripts/**/*.mjs',
      'reddit-proxy/**/*.ts',
      'vite.config.ts',
      'vitest.config.ts',
      'drizzle.config.ts',
      'eslint.config.js',
    ],
    ignores: ['**/*.d.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.scripts.json',
        tsconfigRootDir: import.meta.dirname,
        disallowAutomaticSingleRunInference: true,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    files: ['reddit-proxy/index.js'],
    ignores: ['**/*.d.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.worker.json',
        tsconfigRootDir: import.meta.dirname,
        disallowAutomaticSingleRunInference: true,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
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
        withGlobalObjectChecks([
          ...DOM_ONLY_GLOBALS,
          ...WORKER_STORAGE_GLOBALS,
          ...NODE_ONLY_GLOBALS,
        ]),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: SHARED_RESTRICTED_PATHS,
          patterns: SHARED_RESTRICTED_REGEXES.map((regex) => ({ regex })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: SHARED_RESTRICTED_PATHS,
          regexes: SHARED_RESTRICTED_REGEXES,
        }),
      ],
    },
  },
  // Shared modules under src/lib/offline/ must not relative-import worker/browser offline siblings
  {
    files: ['src/lib/offline/**/*.ts', 'src/lib/offline/**/*.js'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: SHARED_RESTRICTED_PATHS,
          patterns: SHARED_OFFLINE_RESTRICTED_REGEXES.map((regex) => ({
            regex,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: SHARED_RESTRICTED_PATHS,
          regexes: SHARED_OFFLINE_RESTRICTED_REGEXES,
        }),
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
      'src/lib/utils/article-card-ui.ts',
      'src/lib/utils/disclosure-menu.ts',
      'src/lib/utils/focus.ts',
      'src/lib/utils/focus-trap.ts',
      'src/lib/utils/keyboard-shortcuts.ts',
      'src/lib/utils/quick-jump.ts',
      'src/lib/utils/reader-tts.ts',
      'src/lib/utils/sidebar-state.ts',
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
      'no-restricted-globals': [
        'error',
        withGlobalObjectChecks(NODE_ONLY_GLOBALS),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: withTypeImportsAllowed(BROWSER_RESTRICTED_PATHS),
          patterns: BROWSER_RESTRICTED_REGEXES.map((regex) => ({
            regex,
            allowTypeImports: true,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: BROWSER_RESTRICTED_PATHS,
          regexes: BROWSER_RESTRICTED_REGEXES,
          extraRules: [UNROLED_ARIA_LABEL_RULE],
        }),
      ],
    },
  },
  // Classic browser scripts loaded without type="module"
  {
    files: ['static/**/*.js'],
    languageOptions: {
      parser: classicScriptParser,
      sourceType: 'script',
    },
  },
  // Server, Node CLI scripts, and build/ORM config files
  {
    files: [
      'src/app.d.ts',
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
        withGlobalObjectChecks([
          ...DOM_ONLY_GLOBALS,
          ...WORKER_STORAGE_GLOBALS,
        ]),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: withTypeImportsAllowed(SERVER_RESTRICTED_PATHS),
          patterns: [
            ...SERVER_RESTRICTED_REGEXES.map((regex) => ({
              regex,
              allowTypeImports: true,
            })),
            {
              regex: SERVER_OFFLINE_TYPES_REGEX,
              allowImportNames: ['DEFAULT_OFFLINE_LIMITS'],
              allowTypeImports: true,
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: SERVER_RESTRICTED_PATHS,
          regexes: [...SERVER_RESTRICTED_REGEXES, SERVER_OFFLINE_TYPES_REGEX],
        }),
      ],
    },
  },
  // Root build, test, lint, and ORM config files allow framework/compiler config packages
  {
    files: ['*.config.ts', '*.config.js', '*.config.mjs', '*.config.cjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: withTypeImportsAllowed(CONFIG_RESTRICTED_PATHS),
          patterns: CONFIG_RESTRICTED_REGEXES.map((regex) => ({
            regex,
            allowTypeImports: true,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: CONFIG_RESTRICTED_PATHS,
          regexes: CONFIG_RESTRICTED_REGEXES,
        }),
      ],
    },
  },
  // Worker-safe offline modules shared between Browser and Service Worker
  {
    files: [
      'src/lib/offline/data-envelope.ts',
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
        withGlobalObjectChecks([...DOM_ONLY_GLOBALS, ...NODE_ONLY_GLOBALS]),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: SHARED_RESTRICTED_PATHS,
          patterns: WORKER_OFFLINE_RESTRICTED_REGEXES.map((regex) => ({
            regex,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: SHARED_RESTRICTED_PATHS,
          regexes: WORKER_OFFLINE_RESTRICTED_REGEXES,
        }),
      ],
    },
  },
  // Cloudflare Worker proxy
  {
    files: ['reddit-proxy/**/*.js', 'reddit-proxy/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.worker,
        ...NON_BROWSER_STORAGE_OVERRIDES,
      },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        withGlobalObjectChecks([...DOM_ONLY_GLOBALS, ...NODE_ONLY_GLOBALS]),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: SHARED_RESTRICTED_PATHS,
          patterns: CLOUDFLARE_WORKER_RESTRICTED_REGEXES.map((regex) => ({
            regex,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: SHARED_RESTRICTED_PATHS,
          regexes: CLOUDFLARE_WORKER_RESTRICTED_REGEXES,
        }),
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
        withGlobalObjectChecks([...DOM_ONLY_GLOBALS, ...NODE_ONLY_GLOBALS]),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: SHARED_RESTRICTED_PATHS,
          patterns: SERVICE_WORKER_RESTRICTED_REGEXES.map((regex) => ({
            regex,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...createRestrictedImportSyntaxRules({
          paths: SHARED_RESTRICTED_PATHS,
          regexes: SERVICE_WORKER_RESTRICTED_REGEXES,
        }),
      ],
    },
  },
  // Vitest setup, test-utils helpers, and unit test suites (Node runner with stubbed DOM/worker globals)
  {
    files: [
      'src/test-setup.ts',
      'src/lib/test-utils/**/*.ts',
      'src/lib/test-utils/**/*.js',
      '**/*.test.ts',
      '**/*.test.js',
      '**/*.spec.ts',
      '**/*.spec.js',
    ],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'no-restricted-globals': 'off',
      'no-restricted-imports': 'off',
      'no-restricted-syntax': 'off',
    },
  },
];
