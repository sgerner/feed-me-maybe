import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, minifySync, type Plugin, type PluginOption } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { withPwa } from '@vite-pwa/sveltekit';
import { createBundledPackagesPlugins } from './scripts/bundled-packages.ts';

const bundledPackages = createBundledPackagesPlugins();

export const OFFLINE_SHELL_ROUTES = [
  '/',
  '/saved',
  '/search',
  '/history',
  '/digest',
  '/recovery',
  '/feeds',
  '/feeds/[id]',
  '/articles/[id]',
  '/highlights',
  '/snoozed',
] as const;
const OFFLINE_STATIC_URLS = [
  'offline',
  'offline.js',
  'brand-mark.svg',
  'favicon-32x32.png',
  'favicon-16x16.png',
  'favicon.ico',
] as const;
const SVELTEKIT_APP_MANIFEST_KEY =
  '.svelte-kit/generated/build/client-optimized/app.js';
const SVELTEKIT_NODE_MANIFEST_PREFIX =
  '.svelte-kit/generated/build/client-optimized/nodes/';

export interface ViteManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}

export interface PrecacheManifestEntry {
  url: string;
  revision?: string | null;
  size?: number;
  integrity?: string;
}

function readBalancedLiteral(
  source: string,
  openIndex: number,
  openChar: '{' | '[',
  closeChar: '}' | ']',
): { text: string; endIndex: number } {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;

  for (let index = openIndex; index < source.length; index++) {
    const ch = source[index];
    if (quote) {
      if (ch === '\\') {
        index++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return {
          text: source.slice(openIndex, index + 1),
          endIndex: index + 1,
        };
      }
    }
  }

  throw new Error(`Unclosed ${openChar}${closeChar} block in SvelteKit app.js`);
}

function parseOfflineRouteNodeIds(
  appJs: string,
  routes: readonly string[] = OFFLINE_SHELL_ROUTES,
): Set<number> {
  const nodeIds = new Set<number>([0, 1]);

  const serverLoadsMatch = appJs.match(
    /export\s+const\s+server_loads\s*=\s*\[([^\]]*)\]/,
  );
  if (serverLoadsMatch) {
    for (const match of serverLoadsMatch[1].matchAll(/\d+/g)) {
      nodeIds.add(Number(match[0]));
    }
  }

  const dictDecl = appJs.match(/export\s+const\s+dictionary\s*=\s*\{/);
  if (!dictDecl || dictDecl.index === undefined) {
    throw new Error('Could not find route dictionary in SvelteKit app.js');
  }
  const openBraceIndex = appJs.indexOf('{', dictDecl.index);
  const { text: dictBody } = readBalancedLiteral(
    appJs,
    openBraceIndex,
    '{',
    '}',
  );

  const tuplesByRoute = new Map<string, string>();
  let cursor = 1;
  while (cursor < dictBody.length - 1) {
    while (cursor < dictBody.length - 1 && /[\s,]/.test(dictBody[cursor])) {
      cursor++;
    }
    if (cursor >= dictBody.length - 1) break;

    const keyQuote = dictBody[cursor];
    if (keyQuote !== '"' && keyQuote !== "'") {
      throw new Error('Unexpected dictionary key format in SvelteKit app.js');
    }
    let keyEnd = cursor + 1;
    while (keyEnd < dictBody.length) {
      if (dictBody[keyEnd] === '\\') {
        keyEnd += 2;
        continue;
      }
      if (dictBody[keyEnd] === keyQuote) break;
      keyEnd++;
    }
    const rawKey = dictBody.slice(cursor, keyEnd + 1);
    const routeKey =
      keyQuote === '"'
        ? (JSON.parse(rawKey) as string)
        : rawKey.slice(1, -1).replaceAll("\\'", "'");

    const tupleStart = dictBody.indexOf('[', keyEnd + 1);
    if (tupleStart === -1) {
      throw new Error(`Missing node tuple for route ${routeKey}`);
    }
    const { text: tupleText, endIndex } = readBalancedLiteral(
      dictBody,
      tupleStart,
      '[',
      ']',
    );
    tuplesByRoute.set(routeKey, tupleText);
    cursor = endIndex;
  }

  for (const route of routes) {
    const tupleText = tuplesByRoute.get(route);
    if (tupleText === undefined) {
      throw new Error(
        `Offline route ${route} is missing from SvelteKit client dictionary`,
      );
    }
    for (const match of tupleText.matchAll(/~?(\d+)/g)) {
      nodeIds.add(Number(match[1]));
    }
  }

  return nodeIds;
}

export function normalizeSvelteKitPrecacheUrl(
  rawUrl: string,
  base = '/',
): string | null {
  if (rawUrl === 'prerendered/fallback.html') return null;

  let url = rawUrl;
  if (url.startsWith('client/')) {
    url = url.slice('client/'.length);
  } else if (url.startsWith('prerendered/dependencies/')) {
    url = url.slice('prerendered/dependencies/'.length);
  } else if (url.startsWith('prerendered/pages/')) {
    url = url.slice('prerendered/pages/'.length);
  }

  if (url.endsWith('.html')) {
    if (url.startsWith('/')) url = url.slice(1);
    if (url === 'index.html') {
      url = base;
    } else if (url.endsWith('/index.html')) {
      url = url.slice(0, url.lastIndexOf('/'));
    } else {
      url = url.slice(0, url.lastIndexOf('.'));
    }
  }

  return url;
}

export function collectOfflinePrecacheAllowlist(
  appJs: string,
  viteManifest: Record<string, ViteManifestChunk>,
  routes: readonly string[] = OFFLINE_SHELL_ROUTES,
): Set<string> {
  const nodeIds = parseOfflineRouteNodeIds(appJs, routes);
  const queue: string[] = [];

  for (const [key, chunk] of Object.entries(viteManifest)) {
    if (chunk.isEntry && !key.startsWith(SVELTEKIT_NODE_MANIFEST_PREFIX)) {
      queue.push(key);
    }
  }

  for (const nodeId of nodeIds) {
    const nodeKey = `${SVELTEKIT_NODE_MANIFEST_PREFIX}${nodeId}.js`;
    if (!(nodeKey in viteManifest)) {
      throw new Error(
        `Missing Vite client manifest entry for SvelteKit node ${nodeId}`,
      );
    }
    queue.push(nodeKey);
  }

  const visited = new Set<string>();
  const allowed = new Set<string>(OFFLINE_STATIC_URLS);

  while (queue.length > 0) {
    const key = queue.pop()!;
    if (visited.has(key)) continue;
    visited.add(key);

    const chunk = viteManifest[key];
    if (!chunk) continue;

    if (chunk.file) allowed.add(chunk.file);
    for (const css of chunk.css ?? []) allowed.add(css);
    for (const asset of chunk.assets ?? []) allowed.add(asset);
    for (const importedKey of chunk.imports ?? []) queue.push(importedKey);
    if (key !== SVELTEKIT_APP_MANIFEST_KEY) {
      for (const dynamicKey of chunk.dynamicImports ?? []) {
        queue.push(dynamicKey);
      }
    }
  }

  return allowed;
}

export function transformOfflinePrecacheManifest<
  T extends PrecacheManifestEntry,
>(entries: readonly T[], allowlist: ReadonlySet<string>, base = '/'): T[] {
  const filtered: T[] = [];
  for (const entry of entries) {
    const normalizedUrl = normalizeSvelteKitPrecacheUrl(entry.url, base);
    if (!normalizedUrl) continue;
    const lookupUrl =
      normalizedUrl === '/' ? '/' : normalizedUrl.replace(/^\/+/, '');
    if (!allowlist.has(lookupUrl)) continue;
    filtered.push({ ...entry, url: normalizedUrl });
  }
  return filtered;
}

export function collectBuildImmutableUrls(
  viteManifest: Record<string, ViteManifestChunk>,
  base = '/',
): string[] {
  const normalizedBase = base === '/' ? '' : base.replace(/\/+$/, '');
  const urls = new Set<string>();

  const recordAsset = (rawAsset: string | undefined) => {
    if (!rawAsset) return;
    const rel = rawAsset.replace(/^\/+/, '');
    if (!rel.startsWith('_app/immutable/')) return;
    urls.add(`${normalizedBase}/${rel}`);
  };

  for (const chunk of Object.values(viteManifest)) {
    recordAsset(chunk.file);
    for (const css of chunk.css ?? []) recordAsset(css);
    for (const asset of chunk.assets ?? []) recordAsset(asset);
  }

  return [...urls].sort();
}

function immutableAssetsSwPlugin(rootDir = process.cwd()): PluginOption {
  const swEntryPath = path.resolve(rootDir, 'src/sw.ts').replaceAll('\\', '/');
  const clientManifestPath = path.resolve(
    rootDir,
    '.svelte-kit/output/client/.vite/manifest.json',
  );

  return {
    name: 'feed-me-maybe:sw-immutable-assets',
    apply: 'build',
    transform(code, id) {
      const cleanedId = id.split('?')[0].split('#')[0].replaceAll('\\', '/');
      if (cleanedId !== swEntryPath) return null;

      const viteManifest = JSON.parse(
        readFileSync(clientManifestPath, 'utf8'),
      ) as Record<string, ViteManifestChunk>;
      const immutableUrls = collectBuildImmutableUrls(viteManifest, '/');
      return {
        code: `self.__FMM_BUILD_IMMUTABLE_URLS__ = ${JSON.stringify(immutableUrls)};\n${code}`,
        map: null,
      };
    },
  };
}

export const MINIFY_OFFLINE_SCRIPT_PLUGIN_NAME =
  'feed-me-maybe:minify-offline-script';

export function minifyOfflineScriptSource(
  source: string,
  filename = 'offline.js',
): string {
  const result = minifySync(filename, source, {
    module: false,
    compress: true,
    mangle: true,
    sourcemap: false,
  });

  if (result.errors.length > 0) {
    const details = result.errors
      .map((err) =>
        err.codeframe ? `${err.message}\n${err.codeframe}` : err.message,
      )
      .join('\n');
    throw new Error(`Failed to minify ${filename}:\n${details}`);
  }

  if (!result.code || result.code.trim().length === 0) {
    throw new Error(`Minified output for ${filename} is empty`);
  }

  return result.code;
}

export function minifyBuiltOfflineScript(clientOutDir: string): {
  rawBytes: number;
  minifiedBytes: number;
} {
  const offlineJsPath = path.resolve(clientOutDir, 'offline.js');
  if (!existsSync(offlineJsPath)) {
    throw new Error(
      `Expected built offline script at ${offlineJsPath} before minification`,
    );
  }

  const source = readFileSync(offlineJsPath, 'utf8');
  const minified = minifyOfflineScriptSource(source, 'offline.js');
  writeFileSync(offlineJsPath, minified, 'utf8');

  return {
    rawBytes: Buffer.byteLength(source, 'utf8'),
    minifiedBytes: Buffer.byteLength(minified, 'utf8'),
  };
}

export function minifyOfflineScriptPlugin(): Plugin {
  return {
    name: MINIFY_OFFLINE_SCRIPT_PLUGIN_NAME,
    apply: 'build',
    applyToEnvironment(environment) {
      return environment.config.consumer === 'client';
    },
    writeBundle(outputOptions) {
      if (this.environment && this.environment.config.consumer !== 'client') {
        return;
      }
      const outDir =
        outputOptions.dir ??
        (this.environment
          ? path.resolve(
              this.environment.config.root,
              this.environment.config.build.outDir,
            )
          : path.resolve(process.cwd(), '.svelte-kit/output/client'));
      minifyBuiltOfflineScript(outDir);
    },
  };
}

export default defineConfig({
  worker: {
    format: 'es',
    plugins: () => [bundledPackages.webWorkerPlugin()],
  },
  server: {
    port: 5373,
    strictPort: false,
  },
  plugins: [
    bundledPackages.wrapTailwindPlugins(tailwindcss()),
    // withPwa runs sveltekit() itself so the PWA build can hook the adapter.
    withPwa(
      { preprocess: vitePreprocess(), adapter: adapter() },
      {
        base: '/',
        scope: '/',
        // Register /service-worker.js in +layout.svelte only after sign-in so
        // unauthenticated /login visits do not fetch or install the worker.
        injectRegister: null,
        registerType: 'prompt',
        strategies: 'buildSW',
        // Existing installs are registered at this URL; changing it would leave
        // them on the old worker forever. The source file must not live at
        // src/service-worker.* or SvelteKit would build and register it too.
        filename: 'service-worker.js',
        manifest: {
          name: 'Feed Me Maybe',
          short_name: 'FeedMeMaybe',
          description: 'AI-powered RSS reader',
          id: '/',
          theme_color: '#0f172a',
          background_color: '#0f172a',
          display: 'standalone',
          lang: 'en',
          start_url: '/',
          scope: '/',
          categories: ['news', 'productivity'],
          protocol_handlers: [
            {
              protocol: 'web+feed',
              url: '/feeds?subscribe=%s',
            },
          ],
          share_target: {
            action: '/feeds',
            method: 'GET',
            params: {
              title: 'share_title',
              text: 'share_text',
              url: 'share_url',
            },
          },
          shortcuts: [
            {
              name: 'Inbox',
              short_name: 'Inbox',
              description: 'Open the latest feed articles',
              url: '/',
              icons: [
                {
                  src: '/android-chrome-192x192.png',
                  sizes: '192x192',
                  type: 'image/png',
                  purpose: 'any',
                },
              ],
            },
            {
              name: 'Search',
              short_name: 'Search',
              description: 'Search your reading library',
              url: '/search',
              icons: [
                {
                  src: '/android-chrome-192x192.png',
                  sizes: '192x192',
                  type: 'image/png',
                  purpose: 'any',
                },
              ],
            },
            {
              name: 'Digest',
              short_name: 'Digest',
              description: 'Open your calm daily briefing',
              url: '/digest',
              icons: [
                {
                  src: '/android-chrome-192x192.png',
                  sizes: '192x192',
                  type: 'image/png',
                  purpose: 'any',
                },
              ],
            },
            {
              name: 'Saved',
              short_name: 'Saved',
              description: 'Open saved articles',
              url: '/saved',
              icons: [
                {
                  src: '/android-chrome-192x192.png',
                  sizes: '192x192',
                  type: 'image/png',
                  purpose: 'any',
                },
              ],
            },
          ],
          icons: [
            {
              src: '/android-chrome-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/android-chrome-maskable-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'maskable',
            },
            {
              src: '/android-chrome-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/android-chrome-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        buildSW: {
          swSrc: 'src/sw.ts',
          // The plugin always adds a prerendered/** glob; this app prerenders
          // nothing, so strict matching would fail the build.
          globStrict: false,
          // Paths are relative to .svelte-kit/output, so assets live under client/.
          globPatterns: ['client/**/*.{js,css,html,ico,png,svg,webp}'],
          // Project screenshots are documentation, not runtime assets. Excluding
          // them keeps install/update downloads small and prevents oversized
          // screenshots from breaking service-worker generation.
          // The optional voice worker is large and only cached once it is used.
          globIgnores: ['**/projects/**', '**/immutable/workers/**'],
          manifestTransforms: [
            async (entries) => {
              const rootDir = process.cwd();
              const appJs = readFileSync(
                path.resolve(rootDir, SVELTEKIT_APP_MANIFEST_KEY),
                'utf8',
              );
              const viteManifest = JSON.parse(
                readFileSync(
                  path.resolve(
                    rootDir,
                    '.svelte-kit/output/client/.vite/manifest.json',
                  ),
                  'utf8',
                ),
              ) as Record<string, ViteManifestChunk>;
              const allowlist = collectOfflinePrecacheAllowlist(
                appJs,
                viteManifest,
              );
              return {
                manifest: transformOfflinePrecacheManifest(
                  entries,
                  allowlist,
                  '/',
                ),
              };
            },
          ],
          plugins: () => [
            immutableAssetsSwPlugin(),
            bundledPackages.serviceWorkerPlugin(),
          ],
        },
        // SSR/auth navigations are intentionally not given a generic fallback.
        // The custom worker owns only precaching and offline coordination.
      },
    ),
    minifyOfflineScriptPlugin(),
    bundledPackages.svelteKitBuildPlugin(),
  ],
});
