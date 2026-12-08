import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  type BundleOutputTarget,
  type BundledPackagesManifest,
} from './bundled-packages.ts';

export interface PackageJsonManifest {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface LockfilePackageEntry {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  dev?: boolean;
  optional?: boolean;
  devOptional?: boolean;
  peer?: boolean;
  inBundle?: boolean;
  license?: string | string[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  bundleDependencies?: boolean | string[];
  bundledDependencies?: boolean | string[];
  inlinedDependencies?: Record<string, string>;
  engines?: Record<string, string> | string[];
  bin?: Record<string, string> | string;
  funding?: unknown;
  [key: string]: unknown;
}

export interface BuildProductionAuditSetOptions {
  rootDir?: string;
}

interface InstalledPackageManifest {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  bundleDependencies?: boolean | string[];
  bundledDependencies?: boolean | string[];
  inlinedDependencies?: Record<string, string>;
}

export interface PackageLockManifest {
  name: string;
  version: string;
  lockfileVersion: number;
  requires?: boolean;
  packages?: Record<string, LockfilePackageEntry>;
}

export interface ResolvedProductionAuditSet {
  shippedLockfileKeys: string[];
  externalizedLockfileKeys: string[];
  bundledLockfileKeys: string[];
  bundledDevLockfileKeys: string[];
  synthesizedPackageJson: PackageJsonManifest;
  synthesizedPackageLock: PackageLockManifest;
}

const REQUIRED_OUTPUT_TARGETS: readonly BundleOutputTarget[] = [
  'server',
  'client',
  'serviceWorker',
  'css',
];

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
  );
}

export function parseBundledPackagesManifest(
  raw: string,
  manifestLabel = BUNDLED_PACKAGES_MANIFEST_REL_PATH,
): BundledPackagesManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${manifestLabel}: ${detail}`, {
      cause: error,
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Invalid bundle manifest in ${manifestLabel}: expected an object.`,
    );
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(
      `Unsupported bundle manifest version in ${manifestLabel}: expected version 1.`,
    );
  }

  if (!isNonEmptyStringArray(record.packages) || record.packages.length === 0) {
    throw new Error(
      `Invalid bundle manifest in ${manifestLabel}: "packages" must be a non-empty array of strings.`,
    );
  }

  if (
    !record.outputs ||
    typeof record.outputs !== 'object' ||
    Array.isArray(record.outputs)
  ) {
    throw new Error(
      `Invalid bundle manifest in ${manifestLabel}: "outputs" must be an object.`,
    );
  }

  const outputsRecord = record.outputs as Record<string, unknown>;
  const validatedOutputs = {} as Record<BundleOutputTarget, string[]>;
  for (const target of REQUIRED_OUTPUT_TARGETS) {
    const entries = outputsRecord[target];
    if (!Array.isArray(entries) || !isNonEmptyStringArray(entries)) {
      throw new Error(
        `Invalid bundle manifest in ${manifestLabel}: "outputs.${target}" must be an array of non-empty strings.`,
      );
    }
    validatedOutputs[target] = entries;
  }

  return {
    version: 1,
    packages: record.packages,
    outputs: validatedOutputs,
  };
}

export function loadBundledPackagesManifest(
  manifestFilePath: string,
): BundledPackagesManifest {
  if (!existsSync(manifestFilePath)) {
    throw new Error(
      `Bundle manifest is missing at ${manifestFilePath}. Run "npm run build" before "npm run audit:prod".`,
    );
  }
  const raw = readFileSync(manifestFilePath, 'utf8');
  return parseBundledPackagesManifest(raw, manifestFilePath);
}

function resolveManifestSpecToLockfileKey(
  spec: string,
  lockPackages: Record<string, LockfilePackageEntry>,
): string | null {
  const normalized = spec.trim().replaceAll('\\', '/');
  if (!normalized) return null;

  if (
    normalized.startsWith('node_modules/') ||
    normalized.includes('/node_modules/')
  ) {
    const entry = lockPackages[normalized];
    if (!entry || typeof entry.version !== 'string' || !entry.version.trim()) {
      return null;
    }
    return normalized;
  }

  const directKey = `node_modules/${normalized}`;
  const directEntry = lockPackages[directKey];
  if (
    directEntry &&
    typeof directEntry.version === 'string' &&
    directEntry.version.trim()
  ) {
    return directKey;
  }

  return null;
}

function derivePackageNameFromLockfileKey(
  lockfileKey: string,
  entry: LockfilePackageEntry,
): string {
  if (typeof entry.name === 'string' && entry.name.trim()) {
    return entry.name.trim();
  }
  const marker = 'node_modules/';
  const lastIdx = lockfileKey.lastIndexOf(marker);
  return lastIdx === -1
    ? lockfileKey
    : lockfileKey.slice(lastIdx + marker.length);
}

const EXACT_SEMVER_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isExactSemverVersion(spec: string): boolean {
  return EXACT_SEMVER_RE.test(spec.trim());
}

function getAncestorNodeModulesScopes(lockfileKey: string): string[] {
  const scopes: string[] = [];
  let current = lockfileKey;
  scopes.push(`${current}/node_modules`);
  while (true) {
    const idx = current.lastIndexOf('/node_modules/');
    if (idx === -1) break;
    current = current.slice(0, idx);
    scopes.push(`${current}/node_modules`);
  }
  if (scopes.at(-1) !== 'node_modules') {
    scopes.push('node_modules');
  }
  return scopes;
}

function resolveDependencyLockfileKey(
  parentKey: string,
  depName: string,
  lockPackages: Record<string, LockfilePackageEntry>,
): string | null {
  for (const scope of getAncestorNodeModulesScopes(parentKey)) {
    const candidate = `${scope}/${depName}`;
    const entry = lockPackages[candidate];
    if (entry && typeof entry.version === 'string' && entry.version.trim()) {
      return candidate;
    }
  }
  return null;
}

function resolveDependencyInSet(
  parentKey: string,
  depName: string,
  keySet: ReadonlySet<string>,
): string | null {
  for (const scope of getAncestorNodeModulesScopes(parentKey)) {
    const candidate = `${scope}/${depName}`;
    if (keySet.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      result[key] = entry.trim();
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function extractBundledSpec(value: unknown): boolean | string[] | undefined {
  if (value === true) return true;
  if (Array.isArray(value)) {
    const names = value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    return names.length > 0 ? names : undefined;
  }
  return undefined;
}

function readInstalledPackageManifest(
  rootDir: string | undefined,
  lockfileKey: string,
  cache: Map<string, InstalledPackageManifest | null>,
): InstalledPackageManifest | null {
  if (!rootDir) return null;
  if (cache.has(lockfileKey)) {
    return cache.get(lockfileKey) ?? null;
  }

  const pkgJsonPath = path.resolve(rootDir, lockfileKey, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    cache.set(lockfileKey, null);
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${pkgJsonPath}: ${detail}`, {
      cause: error,
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    cache.set(lockfileKey, null);
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const manifest: InstalledPackageManifest = {
    dependencies: extractStringRecord(record.dependencies),
    optionalDependencies: extractStringRecord(record.optionalDependencies),
    bundleDependencies: extractBundledSpec(record.bundleDependencies),
    bundledDependencies: extractBundledSpec(record.bundledDependencies),
    inlinedDependencies: extractStringRecord(record.inlinedDependencies),
  };
  cache.set(lockfileKey, manifest);
  return manifest;
}

export function buildProductionAuditSet(
  packageJson: PackageJsonManifest,
  packageLock: PackageLockManifest,
  bundleManifest: BundledPackagesManifest,
  options: BuildProductionAuditSetOptions = {},
): ResolvedProductionAuditSet {
  const lockPackages = packageLock.packages;
  if (!lockPackages || typeof lockPackages !== 'object') {
    throw new Error('package-lock.json is missing its "packages" map.');
  }

  const allManifestSpecs = new Set<string>(bundleManifest.packages);
  for (const target of REQUIRED_OUTPUT_TARGETS) {
    for (const spec of bundleManifest.outputs[target]) {
      allManifestSpecs.add(spec);
    }
  }

  const unresolvedSpecs: string[] = [];
  const bundledKeySet = new Set<string>();
  for (const spec of [...allManifestSpecs].sort()) {
    const resolvedKey = resolveManifestSpecToLockfileKey(spec, lockPackages);
    if (!resolvedKey) {
      unresolvedSpecs.push(spec);
    } else {
      bundledKeySet.add(resolvedKey);
    }
  }

  if (unresolvedSpecs.length > 0) {
    throw new Error(
      `Unresolved bundled package(s) not found in package-lock.json: ${unresolvedSpecs.join(', ')}`,
    );
  }

  const externalizedKeySet = new Set<string>();
  for (const [key, entry] of Object.entries(lockPackages)) {
    if (key === '') continue;
    if (entry.dev === true) continue;
    if (typeof entry.version !== 'string' || !entry.version.trim()) {
      throw new Error(
        `Non-development lockfile entry "${key}" is missing a resolved version.`,
      );
    }
    externalizedKeySet.add(key);
  }

  const resolvedRootDir = options.rootDir
    ? path.resolve(options.rootDir)
    : undefined;
  const installedManifestCache = new Map<
    string,
    InstalledPackageManifest | null
  >();
  const synthesizedInlineEntries = new Map<string, LockfilePackageEntry>();
  const parentDepLinks = new Map<string, Record<string, string>>();

  function recordParentDepLink(
    parentKey: string,
    depName: string,
    depSpec: string,
    override = false,
  ): void {
    let links = parentDepLinks.get(parentKey);
    if (!links) {
      links = {};
      parentDepLinks.set(parentKey, links);
    }
    if (override || !(depName in links)) {
      links[depName] = depSpec;
    }
  }

  const inBundleEntries = Object.entries(lockPackages).filter(
    ([key, entry]) => key !== '' && entry.inBundle === true,
  );

  const visitedPrebundledMetadata = new Set<string>();
  const visitedTransitiveRuntime = new Set<string>();
  const worklist: Array<{ key: string; expandRuntimeDeps: boolean }> = [
    ...new Set([...externalizedKeySet, ...bundledKeySet]),
  ]
    .sort()
    .map((key) => ({ key, expandRuntimeDeps: false }));

  while (worklist.length > 0) {
    const item = worklist.shift();
    if (!item) break;
    const { key, expandRuntimeDeps } = item;

    const lockEntry = lockPackages[key];
    if (!lockEntry) continue;

    const installedManifest = readInstalledPackageManifest(
      resolvedRootDir,
      key,
      installedManifestCache,
    );

    const pkgDeps: Record<string, string> = {
      ...(lockEntry.dependencies ?? {}),
      ...(installedManifest?.dependencies ?? {}),
    };
    const pkgOptDeps: Record<string, string> = {
      ...(lockEntry.optionalDependencies ?? {}),
      ...(installedManifest?.optionalDependencies ?? {}),
    };

    if (!visitedPrebundledMetadata.has(key)) {
      visitedPrebundledMetadata.add(key);

      const inlinedDeps: Record<string, string> = {
        ...(extractStringRecord(lockEntry.inlinedDependencies) ?? {}),
        ...(installedManifest?.inlinedDependencies ?? {}),
      };

      for (const [depName, depSpec] of Object.entries(inlinedDeps)) {
        const resolvedKey = resolveDependencyLockfileKey(
          key,
          depName,
          lockPackages,
        );
        const exact = isExactSemverVersion(depSpec);
        const matchesResolved =
          resolvedKey !== null &&
          (!exact || lockPackages[resolvedKey].version === depSpec);

        if (matchesResolved) {
          bundledKeySet.add(resolvedKey);
          recordParentDepLink(key, depName, pkgDeps[depName] ?? depSpec);
          worklist.push({ key: resolvedKey, expandRuntimeDeps: true });
        } else if (exact) {
          const nestedKey = `${key}/node_modules/${depName}`;
          if (!lockPackages[nestedKey]) {
            synthesizedInlineEntries.set(nestedKey, {
              version: depSpec,
              inBundle: true,
            });
          }
          bundledKeySet.add(nestedKey);
          recordParentDepLink(key, depName, depSpec, true);
        } else {
          throw new Error(
            `Unresolved pre-inlined dependency "${depName}" (${depSpec}) of "${key}" not found in package-lock.json.`,
          );
        }
      }

      const bundleAll =
        lockEntry.bundleDependencies === true ||
        lockEntry.bundledDependencies === true ||
        installedManifest?.bundleDependencies === true ||
        installedManifest?.bundledDependencies === true;

      const explicitBundledNames = new Set<string>();
      for (const candidate of [
        extractBundledSpec(lockEntry.bundleDependencies),
        extractBundledSpec(lockEntry.bundledDependencies),
        installedManifest?.bundleDependencies,
        installedManifest?.bundledDependencies,
      ]) {
        if (Array.isArray(candidate)) {
          for (const name of candidate) {
            explicitBundledNames.add(name);
          }
        }
      }

      if (bundleAll) {
        for (const [depName, depRange] of Object.entries(pkgDeps)) {
          const resolvedKey = resolveDependencyLockfileKey(
            key,
            depName,
            lockPackages,
          );
          if (!resolvedKey) {
            throw new Error(
              `Unresolved bundled dependency "${depName}" of "${key}" not found in package-lock.json.`,
            );
          }
          bundledKeySet.add(resolvedKey);
          recordParentDepLink(key, depName, depRange);
          worklist.push({ key: resolvedKey, expandRuntimeDeps: true });
        }
        for (const depName of Object.keys(pkgOptDeps)) {
          if (depName in pkgDeps) continue;
          const resolvedKey = resolveDependencyLockfileKey(
            key,
            depName,
            lockPackages,
          );
          if (!resolvedKey) continue;
          bundledKeySet.add(resolvedKey);
          worklist.push({ key: resolvedKey, expandRuntimeDeps: true });
        }
      }

      for (const depName of explicitBundledNames) {
        const isOptionalOnly = depName in pkgOptDeps && !(depName in pkgDeps);
        const resolvedKey = resolveDependencyLockfileKey(
          key,
          depName,
          lockPackages,
        );
        if (!resolvedKey) {
          if (isOptionalOnly) continue;
          throw new Error(
            `Unresolved bundled dependency "${depName}" of "${key}" not found in package-lock.json.`,
          );
        }
        bundledKeySet.add(resolvedKey);
        if (depName in pkgDeps) {
          recordParentDepLink(key, depName, pkgDeps[depName]);
        }
        worklist.push({ key: resolvedKey, expandRuntimeDeps: true });
      }

      const nestedPrefix = `${key}/node_modules/`;
      for (const [childKey, childEntry] of inBundleEntries) {
        if (!childKey.startsWith(nestedPrefix)) continue;
        if (
          typeof childEntry.version !== 'string' ||
          !childEntry.version.trim()
        ) {
          throw new Error(
            `Bundled lockfile entry "${childKey}" is missing a resolved version.`,
          );
        }
        bundledKeySet.add(childKey);
        worklist.push({ key: childKey, expandRuntimeDeps: true });
      }
    }

    if (expandRuntimeDeps && !visitedTransitiveRuntime.has(key)) {
      visitedTransitiveRuntime.add(key);

      for (const [depName, depRange] of Object.entries(pkgDeps)) {
        const resolvedKey = resolveDependencyLockfileKey(
          key,
          depName,
          lockPackages,
        );
        if (!resolvedKey) {
          throw new Error(
            `Unresolved transitive dependency "${depName}" of pre-bundled package "${key}" not found in package-lock.json.`,
          );
        }
        bundledKeySet.add(resolvedKey);
        recordParentDepLink(key, depName, depRange);
        worklist.push({ key: resolvedKey, expandRuntimeDeps: true });
      }

      for (const depName of Object.keys(pkgOptDeps)) {
        if (depName in pkgDeps) continue;
        const resolvedKey = resolveDependencyLockfileKey(
          key,
          depName,
          lockPackages,
        );
        if (!resolvedKey) continue;
        bundledKeySet.add(resolvedKey);
        worklist.push({ key: resolvedKey, expandRuntimeDeps: true });
      }
    }
  }

  const shippedKeySet = new Set<string>([
    ...externalizedKeySet,
    ...bundledKeySet,
  ]);
  const shippedLockfileKeys = [...shippedKeySet].sort();
  const externalizedLockfileKeys = [...externalizedKeySet].sort();
  const bundledLockfileKeys = [...bundledKeySet].sort();
  const bundledDevLockfileKeys = bundledLockfileKeys.filter(
    (key) => !externalizedKeySet.has(key),
  );

  const rootDependencies: Record<string, string> = {
    ...(packageJson.dependencies ?? {}),
  };

  const synthesizedPackages: Record<string, LockfilePackageEntry> = {
    '': {
      name: packageJson.name,
      version: packageJson.version,
      dependencies: rootDependencies,
    },
  };

  for (const key of shippedLockfileKeys) {
    const sourceEntry = synthesizedInlineEntries.get(key) ?? lockPackages[key];
    const clonedEntry: LockfilePackageEntry = structuredClone(sourceEntry);
    delete clonedEntry.dev;
    delete clonedEntry.devOptional;

    const extraLinks = parentDepLinks.get(key);
    if (clonedEntry.dependencies || extraLinks) {
      const retainedDeps: Record<string, string> = {};
      if (clonedEntry.dependencies) {
        for (const [depName, depRange] of Object.entries(
          clonedEntry.dependencies,
        )) {
          if (resolveDependencyInSet(key, depName, shippedKeySet)) {
            retainedDeps[depName] = depRange;
          }
        }
      }
      if (extraLinks) {
        for (const [depName, depRange] of Object.entries(extraLinks)) {
          if (resolveDependencyInSet(key, depName, shippedKeySet)) {
            retainedDeps[depName] = depRange;
          }
        }
      }
      if (Object.keys(retainedDeps).length > 0) {
        clonedEntry.dependencies = retainedDeps;
      } else {
        delete clonedEntry.dependencies;
      }
    }

    synthesizedPackages[key] = clonedEntry;

    const afterRootNm = key.startsWith('node_modules/')
      ? key.slice('node_modules/'.length)
      : key;
    if (!afterRootNm.includes('node_modules/') && clonedEntry.version) {
      const pkgName = derivePackageNameFromLockfileKey(key, clonedEntry);
      rootDependencies[pkgName] ??= clonedEntry.version;
    }
  }

  const synthesizedPackageJson: PackageJsonManifest = {
    name: packageJson.name,
    version: packageJson.version,
    private: packageJson.private ?? true,
    dependencies: rootDependencies,
  };

  const synthesizedPackageLock: PackageLockManifest = {
    name: packageLock.name,
    version: packageLock.version,
    lockfileVersion: packageLock.lockfileVersion,
    requires: packageLock.requires ?? true,
    packages: synthesizedPackages,
  };

  return {
    shippedLockfileKeys,
    externalizedLockfileKeys,
    bundledLockfileKeys,
    bundledDevLockfileKeys,
    synthesizedPackageJson,
    synthesizedPackageLock,
  };
}

export function runProductionAudit(rootDir = process.cwd()): number {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = path.join(
    resolvedRoot,
    BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  );
  const packageJsonPath = path.join(resolvedRoot, 'package.json');
  const packageLockPath = path.join(resolvedRoot, 'package-lock.json');

  const bundleManifest = loadBundledPackagesManifest(manifestPath);
  if (!existsSync(packageJsonPath)) {
    throw new Error(`package.json not found at ${packageJsonPath}`);
  }
  if (!existsSync(packageLockPath)) {
    throw new Error(`package-lock.json not found at ${packageLockPath}`);
  }

  const packageJson = JSON.parse(
    readFileSync(packageJsonPath, 'utf8'),
  ) as PackageJsonManifest;
  const packageLock = JSON.parse(
    readFileSync(packageLockPath, 'utf8'),
  ) as PackageLockManifest;

  const auditSet = buildProductionAuditSet(
    packageJson,
    packageLock,
    bundleManifest,
    { rootDir: resolvedRoot },
  );

  console.log(
    `Auditing ${auditSet.shippedLockfileKeys.length} shipped packages ` +
      `(${auditSet.externalizedLockfileKeys.length} externalized, ` +
      `${auditSet.bundledDevLockfileKeys.length} Vite-bundled from devDependencies)...`,
  );

  const tempDir = mkdtempSync(path.join(tmpdir(), 'feed-me-maybe-audit-prod-'));
  try {
    writeFileSync(
      path.join(tempDir, 'package.json'),
      `${JSON.stringify(auditSet.synthesizedPackageJson, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      path.join(tempDir, 'package-lock.json'),
      `${JSON.stringify(auditSet.synthesizedPackageLock, null, 2)}\n`,
      'utf8',
    );

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = spawnSync(
      npmCmd,
      ['audit', '--package-lock-only', '--omit=dev', '--audit-level=moderate'],
      {
        cwd: tempDir,
        encoding: 'utf8',
        env: process.env,
      },
    );

    if (result.error) {
      throw result.error;
    }
    if (result.stdout) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }

    return result.status ?? 1;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    process.exitCode = runProductionAudit();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[audit:prod] ${message}`);
    process.exitCode = 1;
  }
}
