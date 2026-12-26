import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Plugin, PluginOption } from 'vite';

export const BUNDLED_PACKAGES_MANIFEST_REL_PATH =
  '.svelte-kit/bundled-packages.json';

export type BundleOutputTarget = 'server' | 'client' | 'serviceWorker' | 'css';

export interface BundledPackagesManifest {
  version: 1;
  packages: string[];
  outputs: Record<BundleOutputTarget, string[]>;
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

/**
 * Maps a resolved module ID or watched CSS asset path to its `package-lock.json`
 * package key (for example `node_modules/devalue` or
 * `node_modules/parent/node_modules/child`). Returns `null` for application
 * source files, virtual modules, and cache directories like `node_modules/.vite`.
 */
export function resolveLockfilePackagePath(
  rawId: string,
  rootDir: string,
): string | null {
  const cleaned = rawId.replace(/^\0+/, '').split('?')[0].split('#')[0].trim();
  if (
    !cleaned ||
    cleaned.startsWith('node:') ||
    cleaned.startsWith('virtual:')
  ) {
    return null;
  }

  const normalizedRoot = toPosixPath(path.resolve(rootDir)).replace(/\/+$/, '');
  let normalizedId = toPosixPath(cleaned);

  if (
    path.isAbsolute(cleaned) &&
    !normalizedId.startsWith(`${normalizedRoot}/`) &&
    existsSync(cleaned)
  ) {
    try {
      normalizedId = toPosixPath(realpathSync(cleaned));
    } catch {
      // Keep original path if realpath resolution fails.
    }
  }

  let relPath: string;
  if (normalizedId.startsWith(`${normalizedRoot}/`)) {
    relPath = normalizedId.slice(normalizedRoot.length + 1);
  } else if (normalizedId.startsWith('node_modules/')) {
    relPath = normalizedId;
  } else {
    const firstNm = normalizedId.indexOf('/node_modules/');
    if (firstNm === -1) return null;
    relPath = normalizedId.slice(firstNm + 1);
  }

  const marker = 'node_modules/';
  let lastMarkerIndex = -1;
  let searchFrom = 0;
  while (searchFrom <= relPath.length) {
    const idx = relPath.indexOf(marker, searchFrom);
    if (idx === -1) break;
    if (idx === 0 || relPath[idx - 1] === '/') {
      lastMarkerIndex = idx;
    }
    searchFrom = idx + marker.length;
  }
  if (lastMarkerIndex === -1) return null;

  const afterMarker = relPath.slice(lastMarkerIndex + marker.length);
  const segments = afterMarker.split('/').filter(Boolean);
  if (segments.length === 0 || segments[0].startsWith('.')) {
    return null;
  }

  let packageName: string;
  if (segments[0].startsWith('@')) {
    if (segments.length < 2 || segments[1].startsWith('.')) {
      return null;
    }
    packageName = `${segments[0]}/${segments[1]}`;
  } else {
    packageName = segments[0];
  }

  const prefix = relPath.slice(0, lastMarkerIndex);
  return `${prefix}${marker}${packageName}`;
}

export function createBundledPackagesPlugins(rootDir = process.cwd()) {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = path.join(
    resolvedRoot,
    BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  );
  const recorded: Record<BundleOutputTarget, Set<string>> = {
    server: new Set<string>(),
    client: new Set<string>(),
    serviceWorker: new Set<string>(),
    css: new Set<string>(),
  };
  let initializedBuild = false;

  function recordPath(target: BundleOutputTarget, rawId: string): void {
    const pkgPath = resolveLockfilePackagePath(rawId, resolvedRoot);
    if (pkgPath) {
      recorded[target].add(pkgPath);
    }
  }

  function recordBundleContext(
    ctx: {
      getModuleIds?: () => Iterable<string>;
      getModuleInfo?: (id: string) => unknown;
    },
    bundle: Record<string, { type?: string; moduleIds?: string[] }>,
    target: BundleOutputTarget,
  ): void {
    if (typeof ctx.getModuleIds === 'function') {
      for (const id of ctx.getModuleIds()) {
        const info = ctx.getModuleInfo?.(id) as
          { isExternal?: boolean } | null | undefined;
        if (info?.isExternal) continue;
        const clean = id.split('?')[0].split('#')[0];
        if (clean.endsWith('.css')) {
          recordPath('css', id);
        } else {
          recordPath(target, id);
        }
      }
    }

    for (const output of Object.values(bundle)) {
      if (output?.type === 'chunk' && Array.isArray(output.moduleIds)) {
        for (const id of output.moduleIds) {
          recordPath(target, id);
        }
      }
    }
  }

  function writeManifest(): void {
    const server = [...recorded.server].sort();
    const client = [...recorded.client].sort();
    const serviceWorker = [...recorded.serviceWorker].sort();
    const css = [...recorded.css].sort();
    const allPackages = [
      ...new Set([...server, ...client, ...serviceWorker, ...css]),
    ].sort();

    const manifest: BundledPackagesManifest = {
      version: 1,
      packages: allPackages,
      outputs: {
        server,
        client,
        serviceWorker,
        css,
      },
    };

    mkdirSync(path.dirname(manifestPath), { recursive: true });
    writeFileSync(
      manifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
  }

  function wrapTailwindPlugins(plugins: Plugin[]): Plugin[] {
    return plugins.map((plugin) => {
      if (!plugin.transform) return plugin;

      if (typeof plugin.transform === 'function') {
        const original = plugin.transform;
        return {
          ...plugin,
          async transform(code, id, options) {
            const proxy = Object.create(this, {
              addWatchFile: {
                value: (file: string) => {
                  recordPath('css', file);
                  return this.addWatchFile(file);
                },
              },
            });
            return await original.call(proxy, code, id, options);
          },
        };
      }

      if (
        typeof plugin.transform === 'object' &&
        typeof plugin.transform.handler === 'function'
      ) {
        const originalHandler = plugin.transform.handler;
        return {
          ...plugin,
          transform: {
            ...plugin.transform,
            async handler(code, id, options) {
              const proxy = Object.create(this, {
                addWatchFile: {
                  value: (file: string) => {
                    recordPath('css', file);
                    return this.addWatchFile(file);
                  },
                },
              });
              return await originalHandler.call(proxy, code, id, options);
            },
          },
        };
      }

      return plugin;
    });
  }

  function serviceWorkerPlugin(): PluginOption {
    return {
      name: 'feed-me-maybe:record-bundled-sw-packages',
      apply: 'build',
      generateBundle(_options, bundle) {
        recordBundleContext(
          this,
          bundle as Record<string, { type?: string; moduleIds?: string[] }>,
          'serviceWorker',
        );
      },
    };
  }

  function webWorkerPlugin(): Plugin {
    return {
      name: 'feed-me-maybe:record-bundled-worker-packages',
      apply: 'build',
      generateBundle(_options, bundle) {
        recordBundleContext(
          this,
          bundle as Record<string, { type?: string; moduleIds?: string[] }>,
          'client',
        );
      },
    };
  }

  function svelteKitBuildPlugin(): Plugin {
    return {
      name: 'feed-me-maybe:record-bundled-packages',
      apply: 'build',
      sharedDuringBuild: true,
      configResolved(config) {
        if (config.command !== 'build' || initializedBuild) return;
        initializedBuild = true;
        rmSync(manifestPath, { force: true });
      },
      generateBundle(_options, bundle) {
        const envName = this.environment?.name;
        const target: BundleOutputTarget =
          envName === 'ssr' ? 'server' : 'client';
        recordBundleContext(
          this,
          bundle as Record<string, { type?: string; moduleIds?: string[] }>,
          target,
        );
      },
      buildApp: {
        order: 'post',
        async handler() {
          writeManifest();
        },
      },
    };
  }

  return {
    wrapTailwindPlugins,
    serviceWorkerPlugin,
    webWorkerPlugin,
    svelteKitBuildPlugin,
  };
}
