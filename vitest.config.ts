import fs from 'node:fs/promises';
import path from 'node:path';
import { configDefaults, defineConfig, type Plugin } from 'vitest/config';
import { sveltekit } from '@sveltejs/kit/vite';
import { compile, compileModule, preprocess } from 'svelte/compiler';
import ts from 'typescript';

const SVELTE_DOM_PREFIX = '\0dom-component:';
const SVELTE_DOM_SUFFIX = '.compiled.mjs';

function encodeDomId(cleanId: string): string {
  return `${SVELTE_DOM_PREFIX}${cleanId.replace(/\.svelte/g, '__SVELTE__')}${SVELTE_DOM_SUFFIX}`;
}

function decodeDomId(id: string): string {
  return id
    .slice(SVELTE_DOM_PREFIX.length, -SVELTE_DOM_SUFFIX.length)
    .replace(/__SVELTE__/g, '.svelte');
}

function svelteClientDomPlugin(): Plugin {
  return {
    name: 'vitest-svelte-client-dom',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (source.startsWith(SVELTE_DOM_PREFIX)) return source;
      const cleanImporter = importer?.startsWith(SVELTE_DOM_PREFIX)
        ? decodeDomId(importer)
        : importer;
      const cleanSource = source.split('?', 1)[0];
      if (cleanSource.endsWith('.css')) {
        return '\0dom-empty-style.mjs';
      }
      if (
        !cleanSource.endsWith('.svelte') &&
        !cleanSource.endsWith('.svelte.ts') &&
        !cleanSource.endsWith('.svelte.js')
      ) {
        if (importer?.startsWith(SVELTE_DOM_PREFIX)) {
          return this.resolve(source, cleanImporter, {
            ...options,
            skipSelf: true,
          });
        }
        return null;
      }
      const resolved = await this.resolve(source, cleanImporter, {
        ...options,
        skipSelf: true,
      });
      if (!resolved || resolved.external) return null;
      const cleanId = resolved.id.split('?', 1)[0];
      return encodeDomId(cleanId);
    },
    async load(id) {
      if (id === '\0dom-empty-style.mjs') return 'export default {};';
      if (!id.startsWith(SVELTE_DOM_PREFIX)) return null;
      const cleanId = decodeDomId(id);
      const code = await fs.readFile(cleanId, 'utf8');
      if (cleanId.endsWith('.svelte')) {
        const preprocessed = await preprocess(
          code,
          {
            script({ content, attributes }) {
              if (attributes.lang === 'ts') {
                const out = ts.transpileModule(content, {
                  fileName: cleanId,
                  compilerOptions: {
                    target: ts.ScriptTarget.ESNext,
                    module: ts.ModuleKind.ESNext,
                    verbatimModuleSyntax: true,
                  },
                });
                return { code: out.outputText };
              }
            },
          },
          { filename: cleanId },
        );
        const compiled = compile(preprocessed.code, {
          filename: cleanId,
          generate: 'client',
          css: 'injected',
        });
        return {
          code: compiled.js.code,
          map: compiled.js.map,
        };
      }
      const jsSource = cleanId.endsWith('.svelte.ts')
        ? ts.transpileModule(code, {
            fileName: cleanId,
            compilerOptions: {
              target: ts.ScriptTarget.ESNext,
              module: ts.ModuleKind.ESNext,
              verbatimModuleSyntax: true,
            },
          }).outputText
        : code;
      const compiled = compileModule(jsSource, {
        filename: cleanId,
        generate: 'client',
      });
      return {
        code: compiled.js.code,
        map: compiled.js.map,
      };
    },
  };
}

export const BASE_PROJECT_EXCLUDES = [
  ...configDefaults.exclude,
  '**/dist/**',
  '**/.wrangler/**',
  '**/.venv/**',
];

export const SERIAL_TIMING_TESTS = [
  '{src,reddit-proxy,scripts}/**/*.timing.{test,spec}.{js,ts}',
  'src/lib/components/RedditComments.test.ts',
  'src/lib/server/archive.test.ts',
  'src/lib/server/feed/fetcher.test.ts',
  'src/lib/server/feed/resume.test.ts',
  'src/lib/server/normalization.test.ts',
  'src/lib/server/preferences.test.ts',
  'src/lib/server/sources/reddit.test.ts',
  'src/lib/utils/article-images.test.ts',
  'src/lib/utils/format.test.ts',
];

export default defineConfig({
  // Kit loads .env files into $app/env/private under Vitest too. Point it at a
  // directory without any so tests only see what they export themselves.
  plugins: [sveltekit({ env: { dir: 'src' } })],
  test: {
    exclude: [...BASE_PROJECT_EXCLUDES],
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          include: [
            'src/**/*.{test,spec}.{js,ts}',
            'reddit-proxy/**/*.{test,spec}.{js,ts}',
            'scripts/**/*.{test,spec}.{js,ts}',
          ],
          exclude: [
            ...BASE_PROJECT_EXCLUDES,
            'src/**/*.dom.{test,spec}.{js,ts}',
            ...SERIAL_TIMING_TESTS,
          ],
          sequence: {
            groupOrder: 0,
          },
          environment: 'node',
          globals: true,
        },
      },
      {
        extends: true,
        plugins: [svelteClientDomPlugin()],
        resolve: {
          alias: [
            {
              find: /^svelte$/,
              replacement: path.resolve(
                'node_modules/svelte/src/index-client.js',
              ),
            },
            {
              find: /^svelte\/reactivity$/,
              replacement: path.resolve(
                'node_modules/svelte/src/reactivity/index-client.js',
              ),
            },
          ],
        },
        test: {
          name: 'dom',
          include: ['src/**/*.dom.{test,spec}.{js,ts}'],
          exclude: [...BASE_PROJECT_EXCLUDES],
          setupFiles: ['src/test-setup.ts', 'src/lib/test-utils/dom.ts'],
          sequence: {
            groupOrder: 0,
          },
          environment: 'node',
          globals: true,
        },
      },
      {
        extends: true,
        test: {
          name: 'node-serial',
          include: SERIAL_TIMING_TESTS,
          exclude: [
            ...BASE_PROJECT_EXCLUDES,
            'src/**/*.dom.{test,spec}.{js,ts}',
          ],
          fileParallelism: false,
          sequence: {
            groupOrder: 1,
          },
          environment: 'node',
          globals: true,
        },
      },
    ],
    environment: 'node',
    globals: true,
    setupFiles: ['src/test-setup.ts'],
    maxWorkers: '50%',
    testTimeout: 15_000,
    hookTimeout: 15_000,
    unstubGlobals: true,
    restoreMocks: true,
  },
});
