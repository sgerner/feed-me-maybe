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
    filePath = 'src/routes/login/+page.svelte',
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
  ])('rejects <%s %s>', async (tag, attrs) => {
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

  it('enforces no-restricted-syntax in /search while passing clean src/routes/search/+page.svelte', async () => {
    const messages = await lintSvelteSnippet(
      '<div aria-label="Matching feeds">Sources</div>\n',
      'src/routes/search/+page.svelte',
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toContain('aria-label or aria-labelledby');

    const [fileResult] = await eslint.lintFiles([
      'src/routes/search/+page.svelte',
    ]);
    expect(fileResult.messages).toHaveLength(0);
  }, 15_000);

  it('ignores nested .wrangler and dist directories under reddit-proxy while linting worker sources', async () => {
    await expect(eslint.isPathIgnored('reddit-proxy/.wrangler/')).resolves.toBe(
      true,
    );
    await expect(
      eslint.isPathIgnored('reddit-proxy/.wrangler/tmp/bundle.js'),
    ).resolves.toBe(true);
    await expect(eslint.isPathIgnored('reddit-proxy/dist/')).resolves.toBe(
      true,
    );
    await expect(
      eslint.isPathIgnored('reddit-proxy/dist/index.js'),
    ).resolves.toBe(true);
    await expect(eslint.isPathIgnored('.wrangler/state.js')).resolves.toBe(
      true,
    );
    await expect(
      eslint.isPathIgnored('dist/reddit-proxy/index.js'),
    ).resolves.toBe(true);
    await expect(eslint.isPathIgnored('reddit-proxy/index.js')).resolves.toBe(
      false,
    );
  });

  it('allows Node, DOM, and worker globals and test imports in src/test-setup.ts and src/lib/test-utils/dom.ts while banning them in shared src/lib/search-query.ts', async () => {
    const harnessResults = await eslint.lintFiles([
      'src/test-setup.ts',
      'src/lib/test-utils/dom.ts',
    ]);
    for (const fileResult of harnessResults) {
      expect(fileResult.messages).toHaveLength(0);
    }

    const probeSource = [
      "import { parseHTML } from 'linkedom';",
      "import { getDb } from '#lib/server/db/index.ts';",
      'export const probe = [typeof process, typeof window, typeof document, typeof caches, typeof indexedDB, parseHTML, getDb];',
      '',
    ].join('\n');

    for (const harnessPath of [
      'src/test-setup.ts',
      'src/lib/test-utils/dom.ts',
    ]) {
      const [harnessProbe] = await eslint.lintText(probeSource, {
        filePath: harnessPath,
      });
      expect(
        harnessProbe.messages.filter(
          (msg) =>
            msg.ruleId === 'no-restricted-globals' ||
            msg.ruleId === 'no-restricted-imports',
        ),
      ).toHaveLength(0);
    }

    const [sharedProbe] = await eslint.lintText(
      'export const probe = [typeof process, typeof window, typeof caches];\n',
      {
        filePath: 'src/lib/search-query.ts',
      },
    );
    const restrictedMessages = sharedProbe.messages.filter(
      (msg) => msg.ruleId === 'no-restricted-globals',
    );
    expect(restrictedMessages).toHaveLength(3);
    for (const globalName of ['process', 'window', 'caches']) {
      expect(
        restrictedMessages.some((msg) =>
          msg.message.includes(`'${globalName}'`),
        ),
      ).toBe(true);
    }
  });

  it('scopes browser UI utilities (focus-trap, article-card-ui, quick-jump) as browser modules and format/shortcut-targets as shared modules', async () => {
    const cleanFiles = await eslint.lintFiles([
      'src/lib/utils/focus-trap.ts',
      'src/lib/utils/article-card-ui.ts',
      'src/lib/utils/quick-jump.ts',
      'src/lib/utils/shortcut-targets.ts',
      'src/lib/utils/format.ts',
    ]);
    for (const result of cleanFiles) {
      expect(result.messages).toHaveLength(0);
    }

    for (const browserUtilPath of [
      'src/lib/utils/focus-trap.ts',
      'src/lib/utils/article-card-ui.ts',
      'src/lib/utils/quick-jump.ts',
    ]) {
      const [browserProbe] = await eslint.lintText(
        "import { closeDisclosureMenu } from './disclosure-menu.ts';\nexport const active = [typeof document, closeDisclosureMenu, process.env.NODE_ENV];\n",
        { filePath: browserUtilPath },
      );
      expect(
        browserProbe.messages.filter(
          (msg) => msg.ruleId === 'no-restricted-imports',
        ),
      ).toHaveLength(0);
      expect(
        browserProbe.messages.some(
          (msg) =>
            msg.ruleId === 'no-restricted-globals' &&
            msg.message.includes("'process'"),
        ),
      ).toBe(true);
    }

    const [formatBrowserImportViolation] = await eslint.lintText(
      "import { hasShortcutModifiers } from '#lib/utils/keyboard-shortcuts.ts';\nexport const check = hasShortcutModifiers;\n",
      { filePath: 'src/lib/utils/format.ts' },
    );
    expect(
      formatBrowserImportViolation.messages.some(
        (msg) => msg.ruleId === 'no-restricted-imports',
      ),
    ).toBe(true);
  }, 15_000);

  it('rejects forbidden cross-runtime imports across all five runtimes while permitting import type, local server db imports, config imports, and worker-safe offline imports', async () => {
    async function getRestrictedImportMessages(
      source: string,
      filePath: string,
    ) {
      const [result] = await eslint.lintText(source, { filePath });
      return result.messages.filter(
        (msg) => msg.ruleId === 'no-restricted-imports',
      );
    }

    const forbiddenCases: ReadonlyArray<[string, string]> = [
      // 1. Shared runtime
      [
        'src/lib/search-query.ts',
        "import fs from 'node:fs';\nexport { fs };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import * as nodeConstants from 'constants';\nexport { nodeConstants };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import Database from 'better-sqlite3';\nexport { Database };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import { tick } from 'svelte';\nexport { tick };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import { goto } from '$app/navigation';\nexport { goto };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import { getDb } from '#lib/server/db/index.ts';\nexport { getDb };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import { fetchWithCsrf } from '#lib/client/csrf.ts';\nexport { fetchWithCsrf };\n",
      ],
      [
        'src/lib/search-query.ts',
        "import { getMetaValue } from '#lib/offline/db.ts';\nexport { getMetaValue };\n",
      ],
      [
        'src/lib/offline/online-saves.ts',
        "import { getMetaValue } from './db';\nexport { getMetaValue };\n",
      ],
      [
        'src/lib/offline/online-saves.ts',
        "import { installOfflineSync } from './index';\nexport { installOfflineSync };\n",
      ],
      // 2. Browser runtime
      [
        'src/lib/client/csrf.ts',
        "import crypto from 'node:crypto';\nexport { crypto };\n",
      ],
      [
        'src/lib/client/csrf.ts',
        "import Database from 'better-sqlite3';\nexport { Database };\n",
      ],
      [
        'src/lib/client/csrf.ts',
        "import { env } from '$app/env/private';\nexport { env };\n",
      ],
      [
        'src/lib/client/csrf.ts',
        "import { render } from 'svelte/server';\nexport { render };\n",
      ],
      [
        'src/lib/client/csrf.ts',
        "import { getDb } from '#lib/server/db/index.ts';\nexport { getDb };\n",
      ],
      [
        'src/lib/client/ai-settings-state.ts',
        "import { parseLlmJsonObject, type AiProvider } from '#lib/server/ai/client.ts';\nexport type { AiProvider };\nexport { parseLlmJsonObject };\n",
      ],
      // 3. Server runtime
      [
        'src/lib/server/archive.ts',
        "import { tick } from 'svelte';\nexport { tick };\n",
      ],
      [
        'src/lib/server/archive.ts',
        "import { page } from '$app/state';\nexport { page };\n",
      ],
      [
        'src/lib/server/archive.ts',
        "import { fetchWithCsrf } from '#lib/client/csrf.ts';\nexport { fetchWithCsrf };\n",
      ],
      [
        'src/lib/server/archive.ts',
        "import { hasShortcutModifiers } from '#lib/utils/keyboard-shortcuts.ts';\nexport { hasShortcutModifiers };\n",
      ],
      [
        'src/lib/server/archive.ts',
        "import { closeOpenOverflowMenus } from '#lib/utils/article-card-ui.ts';\nexport { closeOpenOverflowMenus };\n",
      ],
      [
        'src/lib/server/archive.ts',
        "import { buildQuickJumpItems } from '#lib/utils/quick-jump.ts';\nexport { buildQuickJumpItems };\n",
      ],
      [
        'src/lib/server/archive.ts',
        "import { getMetaValue } from '#lib/offline/db.ts';\nexport { getMetaValue };\n",
      ],
      [
        'src/routes/saved/+page.server.ts',
        "import { getCachedSavedArticles, type OfflineArticle } from '#lib/offline/store.ts';\nexport type { OfflineArticle };\nexport { getCachedSavedArticles };\n",
      ],
      [
        'src/routes/saved/+page.server.ts',
        "import { OFFLINE_DB_NAME, type OfflineArticle } from '#lib/offline/types.ts';\nexport type { OfflineArticle };\nexport { OFFLINE_DB_NAME };\n",
      ],
      // 4. Cloudflare Worker and worker-safe offline modules
      ['reddit-proxy/index.js', "import fs from 'node:fs';\nexport { fs };\n"],
      [
        'reddit-proxy/index.js',
        "import { fetch as undiciFetch } from 'undici';\nexport { undiciFetch };\n",
      ],
      [
        'reddit-proxy/index.js',
        "import { getDb } from '#lib/server/db/index.ts';\nexport { getDb };\n",
      ],
      [
        'reddit-proxy/index.js',
        "import { getMetaValue } from '#lib/offline/db.ts';\nexport { getMetaValue };\n",
      ],
      [
        'src/lib/offline/store.ts',
        "import { installOfflineSync } from './sync';\nexport { installOfflineSync };\n",
      ],
      [
        'src/lib/offline/store.ts',
        "import { installOfflineSync } from './index';\nexport { installOfflineSync };\n",
      ],
      [
        'src/lib/offline/store.ts',
        "import { fetchWithCsrf } from '#lib/client/csrf.ts';\nexport { fetchWithCsrf };\n",
      ],
      [
        'src/lib/offline/store.ts',
        "import { getDb } from '#lib/server/db/index.ts';\nexport { getDb };\n",
      ],
      // 5. Service Worker runtime
      ['src/sw.ts', "import path from 'node:path';\nexport { path };\n"],
      ['src/sw.ts', "import { tick } from 'svelte';\nexport { tick };\n"],
      ['src/sw.ts', "import { env } from '$app/env';\nexport { env };\n"],
      [
        'src/sw.ts',
        "import { getDb } from '#lib/server/db/index.ts';\nexport { getDb };\n",
      ],
      [
        'src/sw.ts',
        "import { installOfflineSync } from './lib/offline/index';\nexport { installOfflineSync };\n",
      ],
      [
        'src/sw.ts',
        "import { installOfflineSync } from './lib/offline/sync';\nexport { installOfflineSync };\n",
      ],
      [
        'src/sw.ts',
        "import worker from '../reddit-proxy/index.js';\nexport { worker };\n",
      ],
    ];

    for (const [filePath, source] of forbiddenCases) {
      const messages = await getRestrictedImportMessages(source, filePath);
      expect(
        messages.length,
        `expected no-restricted-imports error in ${filePath} for:\n${source}`,
      ).toBeGreaterThan(0);
    }

    const allowedCases: ReadonlyArray<[string, string]> = [
      // Shared allows #lib/constants/* without matching Node 'constants'
      [
        'src/lib/search-query.ts',
        "import { DEFAULT_ARTICLE_SORT } from '#lib/constants/article-sort.ts';\nimport { hasShortcutModifiers } from '#lib/utils/shortcut-targets.ts';\nexport const ok = [DEFAULT_ARTICLE_SORT, hasShortcutModifiers];\n",
      ],
      // Browser allows import type from server DTOs
      [
        'src/lib/client/ai-settings-state.ts',
        "import type { AiProvider } from '#lib/server/ai/types.ts';\nexport type { AiProvider };\n",
      ],
      // Server allows import type from offline and client DTOs and local ./index and ./db modules
      [
        'src/routes/saved/+page.server.ts',
        "import type { OfflineArticle } from '#lib/offline/types.ts';\nimport type { ReaderCrawlState } from '#lib/client/reader-crawl.ts';\nexport type { OfflineArticle, ReaderCrawlState };\n",
      ],
      [
        'src/lib/server/db/migrate.ts',
        "import { getDb } from './index';\nexport { getDb };\n",
      ],
      [
        'src/lib/server/logging.ts',
        "import { getDb } from './db';\nexport { getDb };\n",
      ],
      // Config files allow compiler/plugin config imports
      [
        'vitest.config.ts',
        "import { compile } from 'svelte/compiler';\nimport { withPwa } from '@vite-pwa/sveltekit';\nexport const cfg = [compile, withPwa];\n",
      ],
      // Worker-safe offline and Service Worker allow worker-safe offline modules and shared helpers
      [
        'src/lib/offline/store.ts',
        "import { getMetaValue } from './db';\nimport { normalizeCategoryKey } from '#lib/category.ts';\nexport const ok = [getMetaValue, normalizeCategoryKey];\n",
      ],
      [
        'src/sw.ts',
        "import { clientsClaim } from '@vite-pwa/workbox-swkit/core';\nimport { getMetaValue } from './lib/offline/db';\nimport { replayOfflineMutations } from './lib/offline/outbox';\nimport { parseStoredHideOnOpen } from './lib/offline/state';\nimport { pruneImmutableChunkCache } from './lib/offline/store';\nimport type { CachedLayoutFeedSummary } from './lib/offline/types';\nexport type { CachedLayoutFeedSummary };\nexport const sw = [clientsClaim, getMetaValue, replayOfflineMutations, parseStoredHideOnOpen, pruneImmutableChunkCache];\n",
      ],
    ];

    for (const [filePath, source] of allowedCases) {
      const messages = await getRestrictedImportMessages(source, filePath);
      expect(
        messages,
        `expected zero no-restricted-imports errors in ${filePath} for:\n${source}`,
      ).toHaveLength(0);
    }
  }, 15_000);

  it('enforces Svelte block-lang, no-var, svelte/prefer-const, button-has-type, and no-target-blank while permitting pure-markup components', async () => {
    const [untypedScriptResult] = await eslint.lintText(
      '<script>\n  const ready = true;\n</script>\n<p>{ready}</p>\n',
      { filePath: 'src/routes/login/+page.svelte' },
    );
    expect(
      untypedScriptResult.messages.some(
        (msg) => msg.ruleId === 'svelte/block-lang',
      ),
    ).toBe(true);

    const [jsLangScriptResult] = await eslint.lintText(
      '<script lang="js">\n  const ready = true;\n</script>\n<p>{ready}</p>\n',
      { filePath: 'src/routes/login/+page.svelte' },
    );
    expect(
      jsLangScriptResult.messages.some(
        (msg) => msg.ruleId === 'svelte/block-lang',
      ),
    ).toBe(true);

    const [pureMarkupResult] = await eslint.lintText(
      '<p>Pure markup snippet without a script block</p>\n',
      { filePath: 'src/routes/login/+page.svelte' },
    );
    expect(pureMarkupResult.messages).toHaveLength(0);

    const [violationsResult] = await eslint.lintText(
      [
        '<script lang="ts">',
        "  import { SvelteSet } from 'svelte/reactivity';",
        '  var legacyCount = 1;',
        '  let selectedIds = new SvelteSet<string>();',
        '  let mutableCount = $state(0);',
        '  function bump() {',
        '    mutableCount += 1;',
        '    selectedIds.add(String(mutableCount + legacyCount));',
        '  }',
        '</script>',
        '<button onclick={bump}>{mutableCount} ({selectedIds.size})</button>',
        '<a href="https://example.com/a" target="_blank">No rel</a>',
        '<a href="https://example.com/b" target="_blank" rel="noopener">Missing noreferrer</a>',
        '<a href="https://example.com/c" target="_blank" rel="noreferrer">Missing noopener</a>',
        '',
      ].join('\n'),
      { filePath: 'src/routes/login/+page.svelte' },
    );

    expect(
      violationsResult.messages.filter((msg) => msg.ruleId === 'no-var'),
    ).toHaveLength(1);
    const preferConstMessages = violationsResult.messages.filter(
      (msg) => msg.ruleId === 'svelte/prefer-const',
    );
    expect(preferConstMessages).toHaveLength(1);
    expect(preferConstMessages[0]?.message).toContain("'selectedIds'");
    expect(
      violationsResult.messages.filter(
        (msg) => msg.ruleId === 'svelte/button-has-type',
      ),
    ).toHaveLength(1);
    expect(
      violationsResult.messages.filter(
        (msg) => msg.ruleId === 'svelte/no-target-blank',
      ),
    ).toHaveLength(3);

    const [cleanSvelteResult] = await eslint.lintText(
      [
        '<script lang="ts">',
        "  import { SvelteSet } from 'svelte/reactivity';",
        '  const selectedIds = new SvelteSet<string>();',
        '  let mutableCount = $state(0);',
        '  const anyPayload: any = { ok: true };',
        '  function bump() {',
        '    mutableCount += 1;',
        '    selectedIds.add(String(mutableCount));',
        '  }',
        '</script>',
        '<button type="button" onclick={bump}>{mutableCount} ({selectedIds.size}) {anyPayload.ok}</button>',
        '<a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a>',
        '',
      ].join('\n'),
      { filePath: 'src/routes/login/+page.svelte' },
    );
    expect(cleanSvelteResult.messages).toHaveLength(0);
  }, 15_000);

  it('parses static/offline.js as a classic script rejecting import, export, and top-level await while enforcing no-var/prefer-const and keeping no-explicit-any off', async () => {
    const [offlineFileResult] = await eslint.lintFiles(['static/offline.js']);
    expect(offlineFileResult.messages).toHaveLength(0);

    for (const moduleSyntaxSnippet of [
      'export const leaked = 1;\n',
      "import { parseSearchQuery } from '../src/lib/search-query.ts';\nvoid parseSearchQuery;\n",
      'await Promise.resolve();\n',
    ]) {
      const [syntaxResult] = await eslint.lintText(moduleSyntaxSnippet, {
        filePath: 'static/offline.js',
      });
      expect(
        syntaxResult.messages.some((msg) => msg.fatal === true),
        `expected fatal classic-script parse error for:\n${moduleSyntaxSnippet}`,
      ).toBe(true);
    }

    const [jsRulesResult] = await eslint.lintText(
      [
        '(function () {',
        '  var legacyFlag = true;',
        '  let neverMutated = 42;',
        '  /** @type {any} */',
        '  const untypedValue = { legacyFlag, neverMutated };',
        '  window.addEventListener("online", () => {',
        '    void untypedValue;',
        '  });',
        '})();',
        '',
      ].join('\n'),
      { filePath: 'static/offline.js' },
    );
    expect(
      jsRulesResult.messages.filter((msg) => msg.ruleId === 'no-var'),
    ).toHaveLength(1);
    expect(
      jsRulesResult.messages.filter((msg) => msg.ruleId === 'prefer-const'),
    ).toHaveLength(1);
    expect(
      jsRulesResult.messages.filter(
        (msg) => msg.ruleId === '@typescript-eslint/no-explicit-any',
      ),
    ).toHaveLength(0);

    const [tsExplicitAnyResult] = await eslint.lintText(
      'export const allowExplicitAny = (input: any): any => input;\n',
      { filePath: 'src/lib/search-query.ts' },
    );
    expect(tsExplicitAnyResult.messages).toHaveLength(0);
  }, 15_000);
});
